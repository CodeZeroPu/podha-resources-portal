/**
 * PoDha ICSE — Dedicated Video Lectures Controller (js/videos.js)
 * Reads ?q= on load, updates via history.replaceState, fires search ONLY on submit/chip to protect YouTube quota.
 */
(function () {
  'use strict';

  const FALLBACK_VIDEOS = [
    { videoId: 'MCOOJymaubo', title: 'Calorimetry Complete Chapter in One Shot | Class 10 Physics | ICSE Board', channel: 'ICSE Wallah 9 & 10', subject: 'Physics' },
    { videoId: '428ft-CQwpM', title: 'Refraction of Light at Plane Surfaces Complete Chapter | ICSE Class 10 Physics', channel: 'ICSE Wallah 9 & 10', subject: 'Physics' },
    { videoId: 'n6mqxJEp06c', title: 'Organic Chemistry One Shot | Complete Chapter Revision | ICSE Class 10 Chemistry', channel: 'Sir Tarun Rupani', subject: 'Chemistry' },
    { videoId: 'eZxqMDr6cwE', title: 'Study of Compounds — Ammonia, Nitric & Sulphuric Acid in One Shot | ICSE Class 10', channel: 'ICSE Wallah 9 & 10', subject: 'Chemistry' },
    { videoId: 'xpM28trfzSo', title: 'Genetics: Some Basic Fundamentals Complete Chapter | ICSE Class 10 Biology', channel: 'ICSE Wallah 9 & 10', subject: 'Biology' },
    { videoId: 'TGT0rQRGoiw', title: 'Master Trigonometry in One Shot — ICSE Class 10 Maths in 30 Minutes', channel: 'ICSE 9 & 10 by Unacademy', subject: 'Mathematics' },
    { videoId: 'ETzNsabQ26M', title: 'Complete Topography in One Shot — 10 Marks Guaranteed | ICSE Class 10 Geography', channel: 'ICSE 9 & 10 by Unacademy', subject: 'Geography' },
    { videoId: 'QqI-D79u794', title: 'Objects & OOP in Java Explained with Examples | ICSE Computer Applications', channel: 'SkillUni By Abbas', subject: 'Computer Applications' },
    { videoId: 'V-RO5dFTaf4', title: 'Julius Caesar Act 3 Complete Explanation & Scene Analysis | ICSE Class 10 English', channel: 'ICSE Class 9 & 10', subject: 'English' }
  ];

  function core() {
    return window.PodhaCore;
  }

  function buildPosterFallbackSvg(subjectText) {
    const safeSubj = String(subjectText || 'ICSE Lecture').replace(/[^A-Za-z0-9 &]/g, '').slice(0, 22);
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270" viewBox="0 0 480 270"><rect width="480" height="270" fill="#0b0d0e"/><circle cx="240" cy="122" r="28" fill="#ffffff"/><polygon points="234,110 234,134 254,122" fill="#060708"/><text x="240" y="185" text-anchor="middle" font-family="sans-serif" font-size="15" font-weight="700" fill="#f4f5f4">${safeSubj}</text></svg>`;
    return 'data:image/svg+xml;charset=UTF-8,' + encodeURIComponent(svg);
  }

  function syncUrl(q) {
    try {
      const url = new URL(window.location.href);
      if (q) url.searchParams.set('q', q);
      else url.searchParams.delete('q');
      window.history.replaceState({}, document.title, url.pathname + (url.search || ''));
    } catch (_) {}
  }

  function updateInputControls(val) {
    const clean = String(val || '').trim().replace(/\s+/g, ' ');
    const clearBtn = document.getElementById('clearYoutubeSearchBtn');
    if (clearBtn) clearBtn.classList.toggle('hidden', !clean);

    document.querySelectorAll('.yt-topic-chip').forEach(btn => {
      const active = btn.getAttribute('data-yttopic').toLowerCase() === clean.toLowerCase();
      btn.className = active
        ? 'yt-topic-chip lg-spring min-h-[34px] px-3.5 py-1 rounded-full lg-pill-active text-xs font-semibold whitespace-nowrap shrink-0'
        : 'yt-topic-chip lg-spring min-h-[34px] px-3.5 py-1 rounded-full obs-chip text-xs font-semibold whitespace-nowrap shrink-0';
    });
  }

  function renderCards(items) {
    const grid = document.getElementById('youtubeResultsGrid');
    if (!grid) return;
    grid.innerHTML = '';

    if (!Array.isArray(items) || items.length === 0) {
      grid.className = 'block';
      const empty = document.createElement('div');
      empty.className = 'lg-surface-card rounded-2xl p-8 text-center space-y-2.5';
      const h = document.createElement('div');
      h.className = 'text-sm font-bold text-[#f4f5f4]';
      h.textContent = 'No matching ICSE video lectures found';
      const p = document.createElement('p');
      p.className = 'text-xs text-[#a1a7a5]';
      p.textContent = 'Try topics like "Calorimetry", "Organic Chemistry", "Topography", "Trigonometry", or "Java".';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lg-spring px-4 py-2 rounded-full lg-pill-active text-xs font-semibold';
      btn.textContent = 'Show Featured Lectures';
      btn.addEventListener('click', () => runSearch(''));
      empty.appendChild(h);
      empty.appendChild(p);
      empty.appendChild(btn);
      grid.appendChild(empty);
      return;
    }

    grid.className = 'grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4';
    items.forEach(video => {
      const watchHref = video.watchUrl || `https://www.youtube.com/watch?v=${encodeURIComponent(video.videoId)}`;
      const thumbSrc = video.thumbnailUrl || `https://i.ytimg.com/vi/${encodeURIComponent(video.videoId)}/hqdefault.jpg`;

      const card = document.createElement('article');
      card.className = 'lg-surface-card rounded-2xl overflow-hidden flex flex-col justify-between group';

      const thumbLink = document.createElement('a');
      thumbLink.href = watchHref;
      thumbLink.target = '_blank';
      thumbLink.rel = 'noopener noreferrer';
      thumbLink.className = 'block relative aspect-video bg-[#0b0d0e] overflow-hidden';

      const img = document.createElement('img');
      img.src = thumbSrc;
      img.alt = video.title || 'ICSE Lecture';
      img.loading = 'lazy';
      img.decoding = 'async';
      img.className = 'w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-300';
      img.addEventListener('error', () => { img.src = buildPosterFallbackSvg(video.subject); }, { once: true });

      const badge = document.createElement('span');
      badge.className = 'absolute top-2.5 left-2.5 px-2.5 py-0.5 rounded-full bg-[#060708]/85 text-[10px] font-semibold text-[#f4f5f4] border border-white/15 backdrop-blur-md';
      badge.textContent = video.subject || 'ICSE Class 10';

      thumbLink.appendChild(img);
      thumbLink.appendChild(badge);

      const body = document.createElement('div');
      body.className = 'p-4 space-y-1.5';
      const title = document.createElement('h3');
      title.className = 'text-sm font-semibold text-[#f4f5f4] group-hover:text-white transition line-clamp-2 leading-snug';
      title.textContent = video.title || 'ICSE Lecture';
      const channel = document.createElement('p');
      channel.className = 'text-xs text-[#6d7572] font-medium truncate';
      channel.textContent = video.channel || 'ICSE Educator';
      body.appendChild(title);
      body.appendChild(channel);

      const topWrap = document.createElement('div');
      topWrap.appendChild(thumbLink);
      topWrap.appendChild(body);

      const foot = document.createElement('div');
      foot.className = 'px-4 pb-4 pt-2.5 border-t border-white/[0.08] flex items-center justify-between gap-2';
      const tag = document.createElement('span');
      tag.className = 'text-[11px] font-medium text-[#6d7572]';
      tag.textContent = 'YouTube Lecture';
      const watchBtn = document.createElement('a');
      watchBtn.href = watchHref;
      watchBtn.target = '_blank';
      watchBtn.rel = 'noopener noreferrer';
      watchBtn.className = 'lg-spring inline-flex items-center px-3.5 py-1.5 rounded-full btn-ink-primary text-xs font-semibold';
      watchBtn.textContent = 'Watch →';
      foot.appendChild(tag);
      foot.appendChild(watchBtn);

      card.appendChild(topWrap);
      card.appendChild(foot);
      grid.appendChild(card);
    });
  }

  async function runSearch(rawQuery) {
    const c = core();
    const q = String(rawQuery || '').trim().replace(/\s+/g, ' ');
    const input = document.getElementById('youtubeSearchInput');
    if (input) input.value = q;
    updateInputControls(q);
    syncUrl(q);

    const loadingEl = document.getElementById('youtubeLoadingState');
    const gridEl = document.getElementById('youtubeResultsGrid');
    const badgeEl = document.getElementById('youtubeSourceBadge');
    if (loadingEl) loadingEl.classList.remove('hidden');
    if (gridEl) gridEl.classList.add('hidden');

    let items = null;
    let source = 'curated-icse';

    if (c.API_BASE) {
      try {
        const res = await fetch(`${c.API_BASE}/api/youtube-search?q=${encodeURIComponent(q)}`);
        if (res.ok) {
          const data = await res.json();
          if (data && Array.isArray(data.items)) {
            items = data.items;
            source = data.source || 'curated-icse';
          }
        }
      } catch (_) {}
    }

    if (!items) {
      const lower = q.toLowerCase();
      const filtered = !lower
        ? FALLBACK_VIDEOS
        : FALLBACK_VIDEOS.filter(v => `${v.title} ${v.subject} ${v.channel}`.toLowerCase().includes(lower));
      items = filtered.map(v => ({
        ...v,
        thumbnailUrl: `https://i.ytimg.com/vi/${encodeURIComponent(v.videoId)}/hqdefault.jpg`,
        watchUrl: `https://www.youtube.com/watch?v=${encodeURIComponent(v.videoId)}`
      }));
    }

    if (badgeEl) badgeEl.textContent = source === 'youtube-api' ? 'YouTube' : 'Curated ICSE';
    if (loadingEl) loadingEl.classList.add('hidden');
    if (gridEl) gridEl.classList.remove('hidden');
    renderCards(items);
  }

  document.addEventListener('DOMContentLoaded', () => {
    const c = core();
    c.initPage('videos');
    if (window.PodhaChat) window.PodhaChat.init();

    const form = document.getElementById('youtubeSearchForm');
    const input = document.getElementById('youtubeSearchInput');
    const clearBtn = document.getElementById('clearYoutubeSearchBtn');

    if (form) form.addEventListener('submit', (e) => { e.preventDefault(); runSearch(input ? input.value : ''); });
    if (input) input.addEventListener('input', () => updateInputControls(input.value));
    if (clearBtn) clearBtn.addEventListener('click', () => { runSearch(''); if (input) input.focus(); });

    document.querySelectorAll('.yt-topic-chip').forEach(btn => {
      btn.addEventListener('click', () => runSearch(btn.getAttribute('data-yttopic') || ''));
    });

    document.addEventListener('keydown', (e) => {
      const tag = document.activeElement ? document.activeElement.tagName.toLowerCase() : '';
      if (e.key === '/' && tag !== 'input' && tag !== 'textarea' && tag !== 'select') {
        e.preventDefault();
        if (input) input.focus();
      }
    });

    const params = new URLSearchParams(window.location.search);
    runSearch(params.get('q') || '');
  });
})();
