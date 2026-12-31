#!/usr/bin/env node
/**
 * Daily r/ICSE Study Material Releases Fetcher (4-Day Rolling Retention Window)
 *
 * - Loads existing public/data/reddit-releases.json before writing
 * - Stamps newly discovered study-material posts with a persistent `firstSeenAt` ISO timestamp
 *   (preserving the original `firstSeenAt` unchanged for posts recorded on previous days)
 * - Merges newly found posts with previously saved posts (deduplicated by post ID & canonical URL)
 * - Prunes only items whose `firstSeenAt` is older than 4 days (96 hours) from current run time
 * - Sorts newest first (by `firstSeenAt` / `createdUtc` descending) and writes public/data/reddit-releases.json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const OUTPUT_PATH = path.join(ROOT_DIR, 'public', 'data', 'reddit-releases.json');

const USER_AGENT = process.env.REDDIT_USER_AGENT || 'web:icse-podha-study-portal:v2.2 (educational study aggregator)';
export const RETENTION_WINDOW_MS = 4 * 24 * 60 * 60 * 1000; // 96 hours (4 days)
const MAX_ITEMS = 40;

const BLOCKED_FLAIR_PATTERNS = /\b(meme|memes|shitpost|humor|humour|rant|vent|off-topic|casual|pet|art)\b/i;
const STUDY_FLAIR_PATTERNS = /\b(resource|resources|study|notes|prelim|prelims|paper|papers|pyq|pyqs|guide|tips|helpful|academic|megathread|book|books|material)\b/i;
const STUDY_TEXT_PATTERNS = /\b(notes|pdf|pdfs|prelim|prelims|preboard|pre-board|paper|papers|pyq|pyqs|question\s*bank|sample\s*paper|specimen|cheat\s*sheet|cheatsheet|formula|formulas|revision|drive\.google\.com|docs\.google\.com|archive\.org|chapter|chapterwise|solved|handbook|oswaal|arihant|educart|goyal|vatsal|kisa|topography|topo\s*sheet|java\s*programs|numericals|derivations|diagrams|one\s*shot|oneshot|marking\s*scheme|answer\s*key|compendium|mega\s*dump|study\s*material|worksheet|mind\s*map|mindmap|flashcards)\b/i;
const NEGATIVE_NOISE_PATTERNS = /\b(rate\s*my\s*handwriting|roast\s*my|meme|shitpost)\b/i;

export function buildCuratedFallbackReleases(nowMs = Date.now()) {
  const isoAtOffsetHours = (hoursAgo) => new Date(nowMs - hoursAgo * 3600 * 1000).toISOString();
  const utcAtOffsetHours = (hoursAgo) => Math.floor((nowMs - hoursAgo * 3600 * 1000) / 1000);

  return [
    {
      id: 'icse_seed_prelims_vault',
      title: 'Class 10 ICSE Top Schools Prelim Papers Mega Collection (KISA, Bombay Scottish, Cathedral, DAIS)',
      author: 'u/r_ICSE_Resources',
      flair: 'Resources',
      subject: 'Top Schools Prelims',
      category: 'Prelims & PYQs',
      createdUtc: utcAtOffsetHours(6),
      createdIso: isoAtOffsetHours(6),
      firstSeenAt: isoAtOffsetHours(6),
      permalink: 'https://www.reddit.com/r/ICSE/search/?q=prelim+papers+drive&restrict_sr=1&sort=top',
      externalUrl: 'https://www.reddit.com/r/ICSE/search/?q=prelim+papers+drive&restrict_sr=1&sort=top',
      score: 215,
      numComments: 42
    },
    {
      id: 'icse_seed_physics_formulas',
      title: 'Complete ICSE Class 10 Physics Formula Sheet, Ray Diagrams & Calorimetry Numericals Guide',
      author: 'u/ICSE_StudyVault',
      flair: 'Notes & PDFs',
      subject: 'Physics',
      category: 'Notes & PDFs',
      createdUtc: utcAtOffsetHours(18),
      createdIso: isoAtOffsetHours(18),
      firstSeenAt: isoAtOffsetHours(18),
      permalink: 'https://www.reddit.com/r/ICSE/search/?q=physics+formula+sheet+notes&restrict_sr=1&sort=top',
      externalUrl: 'https://www.reddit.com/r/ICSE/search/?q=physics+formula+sheet+notes&restrict_sr=1&sort=top',
      score: 184,
      numComments: 29
    },
    {
      id: 'icse_seed_chem_compounds',
      title: 'ICSE Chemistry Study of Compounds (HCl, NH3, HNO3, H2SO4) & Organic Reactions One-Page Summary',
      author: 'u/ChemBoardPrep',
      flair: 'Resources',
      subject: 'Chemistry',
      category: 'Notes & PDFs',
      createdUtc: utcAtOffsetHours(30),
      createdIso: isoAtOffsetHours(30),
      firstSeenAt: isoAtOffsetHours(30),
      permalink: 'https://www.reddit.com/r/ICSE/search/?q=chemistry+study+of+compounds+notes&restrict_sr=1&sort=top',
      externalUrl: 'https://www.reddit.com/r/ICSE/search/?q=chemistry+study+of+compounds+notes&restrict_sr=1&sort=top',
      score: 162,
      numComments: 24
    },
    {
      id: 'icse_seed_maths_handbook',
      title: 'Mathematics Formula Booklet: Trigonometry, Matrices, Circles, Mensuration & Ogive Rules',
      author: 'u/MathsCentumICSE',
      flair: 'Notes & PDFs',
      subject: 'Mathematics',
      category: 'Notes & PDFs',
      createdUtc: utcAtOffsetHours(42),
      createdIso: isoAtOffsetHours(42),
      firstSeenAt: isoAtOffsetHours(42),
      permalink: 'https://www.reddit.com/r/ICSE/search/?q=maths+formula+sheet+class+10&restrict_sr=1&sort=top',
      externalUrl: 'https://www.reddit.com/r/ICSE/search/?q=maths+formula+sheet+class+10&restrict_sr=1&sort=top',
      score: 191,
      numComments: 35
    },
    {
      id: 'icse_seed_bio_diagrams',
      title: 'Biology High-Yield Location & Functions Table + Labeled Diagrams Revision Pack',
      author: 'u/BioCentumPrep',
      flair: 'Resources',
      subject: 'Biology',
      category: 'Notes & PDFs',
      createdUtc: utcAtOffsetHours(54),
      createdIso: isoAtOffsetHours(54),
      firstSeenAt: isoAtOffsetHours(54),
      permalink: 'https://www.reddit.com/r/ICSE/search/?q=biology+diagrams+location+function&restrict_sr=1&sort=top',
      externalUrl: 'https://www.reddit.com/r/ICSE/search/?q=biology+diagrams+location+function&restrict_sr=1&sort=top',
      score: 156,
      numComments: 21
    },
    {
      id: 'icse_seed_geo_topo',
      title: 'Geography Topography G43S7 & G43S10 Rules + Climate, Soil & Water High-Scoring Notes',
      author: 'u/GeoTopoHelper',
      flair: 'Study Guide',
      subject: 'Geography',
      category: 'Guides & Strategy',
      createdUtc: utcAtOffsetHours(66),
      createdIso: isoAtOffsetHours(66),
      firstSeenAt: isoAtOffsetHours(66),
      permalink: 'https://www.reddit.com/r/ICSE/search/?q=topography+notes+geography&restrict_sr=1&sort=top',
      externalUrl: 'https://www.reddit.com/r/ICSE/search/?q=topography+notes+geography&restrict_sr=1&sort=top',
      score: 148,
      numComments: 19
    },
    {
      id: 'icse_seed_java_programs',
      title: 'Computer Applications Section B Java Programs, Output Questions & String/Array Cheat Sheet',
      author: 'u/Java100ICSE',
      flair: 'Notes & PDFs',
      subject: 'Computer Applications',
      category: 'Notes & PDFs',
      createdUtc: utcAtOffsetHours(78),
      createdIso: isoAtOffsetHours(78),
      firstSeenAt: isoAtOffsetHours(78),
      permalink: 'https://www.reddit.com/r/ICSE/search/?q=computer+applications+java+notes&restrict_sr=1&sort=top',
      externalUrl: 'https://www.reddit.com/r/ICSE/search/?q=computer+applications+java+notes&restrict_sr=1&sort=top',
      score: 173,
      numComments: 31
    },
    {
      id: 'icse_seed_history_english',
      title: 'History & Civics Crisp Pointwise Notes + Julius Caesar & Treasure Chest Workbook Keywords',
      author: 'u/LitMasterICSE',
      flair: 'Resources',
      subject: 'History & Civics',
      category: 'Notes & PDFs',
      createdUtc: utcAtOffsetHours(88),
      createdIso: isoAtOffsetHours(88),
      firstSeenAt: isoAtOffsetHours(88),
      permalink: 'https://www.reddit.com/r/ICSE/search/?q=history+civics+notes+pdf&restrict_sr=1&sort=top',
      externalUrl: 'https://www.reddit.com/r/ICSE/search/?q=history+civics+notes+pdf&restrict_sr=1&sort=top',
      score: 139,
      numComments: 22
    }
  ];
}

export function decodeHtmlEntities(str) {
  if (!str) return '';
  return String(str)
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#039;|&apos;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export function inferSubject(text) {
  const lower = (text || '').toLowerCase();
  if (/\b(physics|calorimetry|refraction|electromagnetism|radioactivity|ray\s*diagram)\b/.test(lower)) return 'Physics';
  if (/\b(chemistry|organic|mole\s*concept|metallurgy|electrolysis|hcl|nh3|hno3|h2so4|periodic)\b/.test(lower)) return 'Chemistry';
  if (/\b(biology|genetics|transpiration|photosynthesis|circulatory|excretory|nervous|endocrine)\b/.test(lower)) return 'Biology';
  if (/\b(math|maths|mathematics|trigonometry|mensuration|matrices|quadratic|ogive|circles)\b/.test(lower)) return 'Mathematics';
  if (/\b(computer|java|bluej|array|string\s*program|oop)\b/.test(lower)) return 'Computer Applications';
  if (/\b(geography|topography|topo\s*sheet|map\s*marking|climate\s*of\s*india|soil)\b/.test(lower)) return 'Geography';
  if (/\b(history|civics|gandhi|non-cooperation|world\s*war|parliament|judiciary|supreme\s*court)\b/.test(lower)) return 'History & Civics';
  if (/\b(english|julius\s*caesar|treasure\s*chest|grammar|essay|preposition)\b/.test(lower)) return 'English';
  if (/\b(prelim|prelims|preboard|pre-board|kisa|scottish|cathedral|specimen|pyq|pyqs|sample\s*paper)\b/.test(lower)) return 'Top Schools Prelims';
  return 'General ICSE';
}

export function inferCategory(title, flair) {
  const combined = `${title || ''} ${flair || ''}`.toLowerCase();
  if (/\b(prelim|prelims|preboard|pre-board|pyq|pyqs|sample\s*paper|specimen|question\s*paper|kisa)\b/.test(combined)) {
    return 'Prelims & PYQs';
  }
  if (/\b(notes|pdf|pdfs|drive|cheat\s*sheet|cheatsheet|formula|handbook|dump|archive|book|oswaal|arihant|educart)\b/.test(combined)) {
    return 'Notes & PDFs';
  }
  return 'Guides & Strategy';
}

export function sanitizeHttpsUrl(rawUrl, fallbackUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return fallbackUrl;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return fallbackUrl;
    for (const param of ['utm_source', 'utm_medium', 'utm_campaign', 'utm_name', 'utm_term', 'utm_content', 'rdt']) {
      u.searchParams.delete(param);
    }
    return u.href;
  } catch {
    return fallbackUrl;
  }
}

export function normalizeCanonicalUrl(rawUrl) {
  const clean = sanitizeHttpsUrl(rawUrl, '');
  if (!clean) return '';
  return clean.toLowerCase().replace(/\/+$/, '');
}

export function isStudyMaterialPost({ title, selftext, flair, externalUrl, over18, removed }) {
  if (over18 || removed) return false;
  const cleanTitle = (title || '').trim();
  if (cleanTitle.length < 10) return false;
  if (BLOCKED_FLAIR_PATTERNS.test(flair || '')) return false;
  if (NEGATIVE_NOISE_PATTERNS.test(cleanTitle)) return false;

  const hasStudyFlair = STUDY_FLAIR_PATTERNS.test(flair || '');
  const combinedText = `${cleanTitle} ${(selftext || '').slice(0, 600)} ${externalUrl || ''}`;
  const hasStudyKeywords = STUDY_TEXT_PATTERNS.test(combinedText);

  return hasStudyKeywords || (hasStudyFlair && cleanTitle.length >= 16);
}

export function normalizeTitleFingerprint(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .slice(0, 90);
}

/**
 * Merges newly fetched study-material posts with previously saved posts:
 *  - Preserves existing `firstSeenAt` ISO timestamp unchanged for already-seen posts
 *  - Stamps newly discovered posts with `firstSeenAt = new Date(nowMs).toISOString()`
 *  - Deduplicates by post ID and canonical URL
 *  - Prunes only items whose `firstSeenAt` is older than 4 days (96 hours) from `nowMs`
 *  - Sorts newest first (by `firstSeenAt` descending, then `createdUtc` descending)
 */
export function mergeAndPruneReleases(existingItems = [], newlyFetchedItems = [], nowMs = Date.now()) {
  const nowIso = new Date(nowMs).toISOString();

  const existingById = new Map();
  const existingByUrl = new Map();

  const normalizedExisting = [];
  for (const item of Array.isArray(existingItems) ? existingItems : []) {
    if (!item || !item.id || !item.title || !item.permalink) continue;
    const parsedSeen = item.firstSeenAt ? Date.parse(item.firstSeenAt) : NaN;
    const fallbackSeen = item.createdIso && Number.isFinite(Date.parse(item.createdIso))
      ? item.createdIso
      : nowIso;
    const firstSeenAt = Number.isFinite(parsedSeen) ? item.firstSeenAt : fallbackSeen;

    const record = { ...item, firstSeenAt };
    normalizedExisting.push(record);
    existingById.set(record.id, record);

    const canonPerm = normalizeCanonicalUrl(record.permalink);
    if (canonPerm) existingByUrl.set(canonPerm, record);
    const canonExt = normalizeCanonicalUrl(record.externalUrl);
    if (canonExt) existingByUrl.set(canonExt, record);
  }

  // Stamp newly fetched items (keeping original firstSeenAt if previously recorded)
  const stampedIncoming = [];
  for (const incoming of Array.isArray(newlyFetchedItems) ? newlyFetchedItems : []) {
    if (!incoming || !incoming.id || !incoming.title || !incoming.permalink) continue;
    const canonPerm = normalizeCanonicalUrl(incoming.permalink);
    const canonExt = normalizeCanonicalUrl(incoming.externalUrl);
    const prev =
      existingById.get(incoming.id) ||
      (canonPerm && existingByUrl.get(canonPerm)) ||
      (canonExt && existingByUrl.get(canonExt)) ||
      null;

    const firstSeenAt = prev ? prev.firstSeenAt : (
      incoming.firstSeenAt && Number.isFinite(Date.parse(incoming.firstSeenAt))
        ? incoming.firstSeenAt
        : nowIso
    );

    stampedIncoming.push({
      ...(prev || {}),
      ...incoming,
      id: prev ? prev.id : incoming.id,
      firstSeenAt
    });
  }

  // Combine incoming first (so refreshed scores/comments win while keeping preserved firstSeenAt), then remaining existing
  const candidates = [...stampedIncoming, ...normalizedExisting];

  const seenIds = new Set();
  const seenUrls = new Set();
  const merged = [];

  for (const item of candidates) {
    const canonPerm = normalizeCanonicalUrl(item.permalink);
    if (seenIds.has(item.id) || (canonPerm && seenUrls.has(canonPerm))) {
      continue;
    }

    const seenMs = Date.parse(item.firstSeenAt);
    if (!Number.isFinite(seenMs)) continue;

    // 4-day (96-hour) rolling retention check based strictly on persistent firstSeenAt
    if (nowMs - seenMs > RETENTION_WINDOW_MS) {
      continue;
    }

    seenIds.add(item.id);
    if (canonPerm) seenUrls.add(canonPerm);
    merged.push(item);
  }

  merged.sort((a, b) => {
    const diffSeen = Date.parse(b.firstSeenAt) - Date.parse(a.firstSeenAt);
    if (diffSeen !== 0) return diffSeen;
    return (b.createdUtc || 0) - (a.createdUtc || 0);
  });

  return merged.slice(0, MAX_ITEMS);
}

async function getOptionalRedditOAuthToken() {
  const clientId = (process.env.REDDIT_CLIENT_ID || '').trim();
  const clientSecret = (process.env.REDDIT_CLIENT_SECRET || '').trim();
  if (!clientId || !clientSecret) return null;

  const basic = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64');
  const res = await fetch('https://www.reddit.com/api/v1/access_token', {
    method: 'POST',
    headers: {
      'Authorization': `Basic ${basic}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': USER_AGENT
    },
    body: 'grant_type=client_credentials'
  });
  if (!res.ok) return null;
  const data = await res.json().catch(() => null);
  return data && data.access_token ? data.access_token : null;
}

async function fetchJsonEndpoint(endpointUrl, bearerToken = null) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const headers = {
      'User-Agent': USER_AGENT,
      'Accept': 'application/json'
    };
    if (bearerToken) {
      headers['Authorization'] = `Bearer ${bearerToken}`;
    }
    const res = await fetch(endpointUrl, { headers, signal: controller.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${endpointUrl}`);
    }
    const payload = await res.json();
    const children = payload && payload.data && Array.isArray(payload.data.children)
      ? payload.data.children
      : [];

    const items = [];
    for (const child of children) {
      const d = child && child.data;
      if (!d || !d.id || !d.title) continue;
      const removed = Boolean(d.removed_by_category || d.selftext === '[removed]' || d.selftext === '[deleted]');
      const title = decodeHtmlEntities(d.title);
      const flair = decodeHtmlEntities(d.link_flair_text || '');
      const permalink = sanitizeHttpsUrl(
        d.permalink ? `https://www.reddit.com${d.permalink}` : '',
        'https://www.reddit.com/r/ICSE/'
      );
      const externalUrl = sanitizeHttpsUrl(d.url_overridden_by_dest || d.url || permalink, permalink);

      if (!isStudyMaterialPost({
        title,
        selftext: d.selftext || '',
        flair,
        externalUrl,
        over18: Boolean(d.over_18),
        removed
      })) {
        continue;
      }

      const createdUtc = Number(d.created_utc) || Math.floor(Date.now() / 1000);
      items.push({
        id: `t3_${d.id}`,
        title,
        author: d.author && d.author !== '[deleted]' ? `u/${d.author}` : 'u/ICSE_Member',
        flair: flair || 'Study Material',
        subject: inferSubject(`${title} ${flair}`),
        category: inferCategory(title, flair),
        createdUtc,
        createdIso: new Date(createdUtc * 1000).toISOString(),
        permalink,
        externalUrl,
        score: Number(d.score) || 0,
        numComments: Number(d.num_comments) || 0
      });
    }
    return items;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAtomFallback(rssUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const res = await fetch(rssUrl, {
      headers: {
        'User-Agent': USER_AGENT,
        'Accept': 'application/atom+xml, application/xml, text/xml'
      },
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${rssUrl}`);
    const xml = await res.text();
    const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/gi)];
    const items = [];

    for (const match of entries) {
      const block = match[1];
      const idMatch = block.match(/<id>([^<]+)<\/id>/i);
      const titleMatch = block.match(/<title>([\s\S]*?)<\/title>/i);
      const authorMatch = block.match(/<name>([^<]+)<\/name>/i);
      const updatedMatch = block.match(/<(?:published|updated)>([^<]+)<\/(?:published|updated)>/i);
      const linkMatch = block.match(/<link[^>]+href="([^"]+)"/i);
      const categoryMatch = block.match(/<category[^>]+label="([^"]+)"/i);
      const contentMatch = block.match(/<content[^>]*>([\s\S]*?)<\/content>/i);

      const title = decodeHtmlEntities(titleMatch ? titleMatch[1] : '');
      const flair = decodeHtmlEntities(categoryMatch ? categoryMatch[1] : '');
      const permalink = sanitizeHttpsUrl(linkMatch ? decodeHtmlEntities(linkMatch[1]) : '', 'https://www.reddit.com/r/ICSE/');
      const contentText = decodeHtmlEntities(contentMatch ? contentMatch[1].replace(/<[^>]+>/g, ' ') : '');

      if (!isStudyMaterialPost({ title, selftext: contentText, flair, externalUrl: permalink, over18: false, removed: false })) {
        continue;
      }

      const parsedDate = updatedMatch ? Date.parse(updatedMatch[1]) : Date.now();
      const createdUtc = Number.isFinite(parsedDate) ? Math.floor(parsedDate / 1000) : Math.floor(Date.now() / 1000);
      const rawAuthor = authorMatch ? authorMatch[1].trim().replace(/^\/?u\//, '') : 'ICSE_Member';

      items.push({
        id: idMatch ? idMatch[1].trim() : `rss_${normalizeTitleFingerprint(title).slice(0, 24)}`,
        title,
        author: `u/${rawAuthor}`,
        flair: flair || 'Study Material',
        subject: inferSubject(`${title} ${flair}`),
        category: inferCategory(title, flair),
        createdUtc,
        createdIso: new Date(createdUtc * 1000).toISOString(),
        permalink,
        externalUrl: permalink,
        score: 1,
        numComments: 0
      });
    }
    return items;
  } finally {
    clearTimeout(timer);
  }
}

function readExistingItems() {
  try {
    if (!fs.existsSync(OUTPUT_PATH)) return [];
    const parsed = JSON.parse(fs.readFileSync(OUTPUT_PATH, 'utf8'));
    return Array.isArray(parsed.items) ? parsed.items : [];
  } catch {
    return [];
  }
}

export async function syncRedditReleases(nowMs = Date.now()) {
  const existing = readExistingItems();
  let fetched = [];
  let fetchMode = 'live-json';

  const oauthToken = await getOptionalRedditOAuthToken().catch(() => null);
  const hostBase = oauthToken ? 'https://oauth.reddit.com' : 'https://www.reddit.com';
  if (oauthToken) fetchMode = 'live-oauth';

  const jsonFeeds = [
    `${hostBase}/r/ICSE/new.json?limit=75&raw_json=1`,
    `${hostBase}/r/ICSE/hot.json?limit=50&raw_json=1`,
    `${hostBase}/r/ICSE/search.json?q=flair%3AResources+OR+notes+OR+prelims+OR+pdf&restrict_sr=1&sort=new&limit=50&raw_json=1`
  ];

  for (const feedUrl of jsonFeeds) {
    try {
      const part = await fetchJsonEndpoint(feedUrl, oauthToken);
      fetched = fetched.concat(part);
      if (fetched.length >= 20) break;
    } catch (err) {
      console.warn(`[reddit-sync] JSON feed notice (${feedUrl}): ${err.message}`);
    }
  }

  if (fetched.length === 0) {
    const rssFeeds = [
      'https://www.reddit.com/r/ICSE/new.rss',
      'https://www.reddit.com/r/ICSE/hot.rss'
    ];
    for (const rssUrl of rssFeeds) {
      try {
        const part = await fetchAtomFallback(rssUrl);
        fetched = fetched.concat(part);
        if (part.length > 0) fetchMode = 'live-rss';
      } catch (err) {
        console.warn(`[reddit-sync] RSS fallback notice (${rssUrl}): ${err.message}`);
      }
    }
  }

  // If live posts arrived, drop placeholder seed items before merging; otherwise retain valid existing items within 4-day window
  const baseExisting = fetched.length > 0
    ? existing.filter(i => !String(i.id || '').startsWith('icse_seed_'))
    : existing;

  let combined = mergeAndPruneReleases(baseExisting, fetched, nowMs);

  if (combined.length === 0) {
    fetchMode = 'curated-seed';
    combined = mergeAndPruneReleases([], buildCuratedFallbackReleases(nowMs), nowMs);
  } else if (fetched.length === 0) {
    fetchMode = 'rolling-cache';
  }

  const output = {
    subreddit: 'r/ICSE',
    updatedAt: new Date(nowMs).toISOString(),
    retentionHours: RETENTION_WINDOW_MS / (3600 * 1000),
    sourceMode: fetchMode,
    count: combined.length,
    items: combined
  };

  fs.mkdirSync(path.dirname(OUTPUT_PATH), { recursive: true });
  fs.writeFileSync(OUTPUT_PATH, JSON.stringify(output, null, 2) + '\n', 'utf8');
  console.log(`[reddit-sync] Wrote ${combined.length} study-material releases (${fetchMode}, 96h retention) to ${path.relative(ROOT_DIR, OUTPUT_PATH)}`);
  return output;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  syncRedditReleases().catch((err) => {
    console.error('[reddit-sync] Fatal error:', err.message);
    process.exitCode = 1;
  });
}
