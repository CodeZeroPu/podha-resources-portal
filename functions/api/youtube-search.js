/**
 * GET /api/youtube-search?q=
 * Live YouTube Data API v3 search (context.env.YOUTUBE_API_KEY) with 24-hour multi-layer caching
 * (in-isolate Map + Cloudflare Cache API caches.default + Cache-Control headers) and a 13-video
 * oEmbed-verified ICSE Class 10 fallback catalog used when YOUTUBE_API_KEY is unset or quota fails.
 */

import { sanitizeErrorMessage } from '../_shared.js';

export const YOUTUBE_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
export const YOUTUBE_QUOTA_FALLBACK_TTL_MS = 15 * 60 * 1000; // 15 minutes on quota error
const MAX_CACHE_ENTRIES = 1000;

export const youtubeSearchCache = new Map();
const youtubeInFlight = new Map();

export const CURATED_ICSE_VIDEOS = [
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

export function normalizeYoutubeQuery(rawQuery) {
  return String(rawQuery || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .slice(0, 100);
}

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

export function searchCuratedIcseVideos(rawQuery) {
  const q = normalizeYoutubeQuery(rawQuery);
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

async function fetchYoutubeApiSearch(normalizedQuery, apiKey) {
  const scopedQ = normalizedQuery
    ? (/icse/i.test(normalizedQuery) ? normalizedQuery : `ICSE Class 10 ${normalizedQuery}`)
    : 'ICSE Class 10 one shot revision';

  const endpoint =
    `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&safeSearch=strict&maxResults=9&relevanceLanguage=en` +
    `&q=${encodeURIComponent(scopedQ)}&key=${encodeURIComponent(apiKey)}`;

  const res = await fetch(endpoint, { method: 'GET' });
  if (!res.ok) {
    let reason = '';
    try {
      const errJson = await res.json();
      reason = (errJson && errJson.error && errJson.error.errors && errJson.error.errors[0] && errJson.error.errors[0].reason) || '';
    } catch {}
    const err = new Error(`YouTube API status ${res.status}${reason ? ` (${reason})` : ''}`);
    err.statusCode = res.status;
    err.isQuotaError = res.status === 403 || /quota|limit/i.test(reason);
    throw err;
  }

  const parsed = await res.json();
  const items = Array.isArray(parsed.items) ? parsed.items : [];
  return items
    .filter(it => it && it.id && typeof it.id.videoId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(it.id.videoId))
    .map(it => formatVideoCard({
      videoId: it.id.videoId,
      title: it.snippet && it.snippet.title,
      channel: it.snippet && it.snippet.channelTitle,
      subject: normalizedQuery ? normalizedQuery.replace(/\b\w/g, c => c.toUpperCase()) : 'ICSE Class 10'
    }));
}

function getEdgeCacheSafe() {
  try {
    if (typeof caches !== 'undefined' && caches && caches.default) {
      return caches.default;
    }
  } catch {}
  return null;
}

export async function onRequestGet(context) {
  const { request, env = {} } = context;
  const reqUrl = new URL(request.url);
  const normalizedQ = normalizeYoutubeQuery(reqUrl.searchParams.get('q') || '');
  const apiKey = String(env.YOUTUBE_API_KEY || '').trim();
  const cacheKey = `${apiKey ? 'api' : 'curated'}:${normalizedQ}`;
  const now = Date.now();

  // Layer 1: In-isolate Map cache (24h TTL)
  const memCached = youtubeSearchCache.get(cacheKey);
  if (memCached && memCached.expiresAt > now) {
    return new Response(JSON.stringify({
      ok: true,
      query: normalizedQ,
      source: memCached.source,
      cached: true,
      items: memCached.items
    }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': memCached.cacheControl
      }
    });
  }

  // Layer 2: Cloudflare Edge Cache API (caches.default)
  const edgeCache = getEdgeCacheSafe();
  const edgeCacheRequest = edgeCache
    ? new Request(`https://podha-edge-cache.internal/api/youtube-search?mode=${apiKey ? 'api' : 'curated'}&q=${encodeURIComponent(normalizedQ)}`)
    : null;

  if (edgeCache && edgeCacheRequest) {
    try {
      const edgeHit = await edgeCache.match(edgeCacheRequest);
      if (edgeHit) {
        const payload = await edgeHit.json();
        return new Response(JSON.stringify({ ...payload, cached: true }), {
          status: 200,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': edgeHit.headers.get('Cache-Control') || 'public, max-age=3600, s-maxage=86400'
          }
        });
      }
    } catch {}
  }

  // Deduplicate concurrent identical searches inside the isolate
  let workPromise = youtubeInFlight.get(cacheKey);
  if (!workPromise) {
    workPromise = (async () => {
      let items = null;
      let source = 'curated-icse';
      let ttlMs = YOUTUBE_CACHE_TTL_MS;
      let cacheControl = 'public, max-age=3600, s-maxage=86400, stale-while-revalidate=86400';

      if (apiKey) {
        try {
          const apiItems = await fetchYoutubeApiSearch(normalizedQ, apiKey);
          if (Array.isArray(apiItems) && apiItems.length > 0) {
            items = apiItems;
            source = 'youtube-api';
          }
        } catch (err) {
          console.warn('[Pages/YouTubeSearch] Falling back to curated ICSE catalog:', sanitizeErrorMessage(err && err.message));
          ttlMs = YOUTUBE_QUOTA_FALLBACK_TTL_MS;
          cacheControl = 'public, max-age=300, s-maxage=900';
        }
      }

      if (!items) {
        items = searchCuratedIcseVideos(normalizedQ);
        source = 'curated-icse';
      }

      if (youtubeSearchCache.size >= MAX_CACHE_ENTRIES) {
        const oldestKey = youtubeSearchCache.keys().next().value;
        if (oldestKey) youtubeSearchCache.delete(oldestKey);
      }
      youtubeSearchCache.set(cacheKey, {
        items,
        source,
        cacheControl,
        expiresAt: Date.now() + ttlMs
      });

      return { items, source, cacheControl };
    })();

    youtubeInFlight.set(cacheKey, workPromise);
  }

  let result;
  try {
    result = await workPromise;
  } finally {
    youtubeInFlight.delete(cacheKey);
  }

  const body = JSON.stringify({
    ok: true,
    query: normalizedQ,
    source: result.source,
    cached: false,
    items: result.items
  });

  const response = new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': result.cacheControl
    }
  });

  if (edgeCache && edgeCacheRequest) {
    const putPromise = edgeCache.put(edgeCacheRequest, response.clone()).catch(() => {});
    if (typeof context.waitUntil === 'function') {
      context.waitUntil(putPromise);
    }
  }

  return response;
}
