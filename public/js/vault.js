/**
 * PoDha ICSE — Dedicated PDF Vault & Continuous Multi-Page Canvas Viewer (js/vault.js)
 * Features:
 *  - Self-hosted PDF.js worker (/vendor/pdfjs/pdf.worker.min.js) under strict same-origin CSP
 *  - Continuous vertical scroll across all pages (1..N) with CLS-free pre-sized page slots
 *  - Per-file & per-page intrinsic dimension scaling (Fit Width, Fit Page, and 50%–300% zoom)
 *  - HiDPI DPR-clamped canvas rendering (max 2x), IntersectionObserver lazy rendering & memory eviction
 *  - Debounced ResizeObserver with scroll-page anchoring across window resize, chat rail toggle & rotation
 *  - Reads & syncs ?q=, ?subject=, ?folder=, ?preset=, ?collection=, and ?file= via history.replaceState
 */
(function (global) {
  'use strict';

  const ITEMS_PER_PAGE = 36;
  const FRESH_WINDOW_DAYS = 30;
  const PDFJS_WORKER_SRC = '/vendor/pdfjs/pdf.worker.min.js';
  const PDF_RANGE_CHUNK_SIZE = 262144; // 256 KB HTTP Range chunks for instant Page-1 paint on 20–50 MiB PDFs

  // Zoom & layout constants
  const ZOOM_STEPS = [0.5, 0.65, 0.75, 0.85, 1.0, 1.15, 1.3, 1.5, 1.75, 2.0, 2.5, 3.0];
  const MIN_ZOOM_FACTOR = 0.5;
  const MAX_ZOOM_FACTOR = 3.0;
  const MAX_READABLE_PORTRAIT_WIDTH = 940;
  const MAX_READABLE_LANDSCAPE_WIDTH = 1060;
  const LAZY_ROOT_MARGIN = '900px 0px';
  const EVICT_PAGE_DISTANCE = 8;
  const EVICT_MIN_DOC_PAGES = 16;

  function clampZoomMultiplier(z) {
    const num = Number(z);
    if (!Number.isFinite(num)) return 1.0;
    return Math.min(MAX_ZOOM_FACTOR, Math.max(MIN_ZOOM_FACTOR, Math.round(num * 100) / 100));
  }

  /**
   * Pure per-page dimension & HiDPI canvas scaling calculator.
   * Preserves each page's exact intrinsic aspect ratio (portrait, landscape, rotated, or high-DPI scan).
   *
   * @param {Object} opts
   * @param {number} opts.intrinsicWidth   Page width at scale=1 (from page.getViewport({ scale: 1 }))
   * @param {number} opts.intrinsicHeight  Page height at scale=1
   * @param {number} opts.containerWidth   Scroll viewport clientWidth in CSS px
   * @param {number} opts.containerHeight  Scroll viewport clientHeight in CSS px
   * @param {'fit-width'|'fit-page'} [opts.scaleMode='fit-width']
   * @param {number} [opts.zoomFactor=1]   Manual zoom multiplier (0.5 = 50% .. 3.0 = 300% of fitted size)
   * @param {number} [opts.dpr=1]          Device pixel ratio (clamped to [1, 2])
   * @param {boolean} [opts.capReadableWidth=true] Cap Fit-Width on ultrawide screens for comfortable reading
   */
  function computePdfPageLayout(opts) {
    const baseW = Math.max(1, Number(opts && opts.intrinsicWidth) || 595);
    const baseH = Math.max(1, Number(opts && opts.intrinsicHeight) || 842);
    const contW = Math.max(200, Number(opts && opts.containerWidth) || 390);
    const contH = Math.max(200, Number(opts && opts.containerHeight) || 640);
    const mode = (opts && opts.scaleMode) === 'fit-page' ? 'fit-page' : 'fit-width';
    const zoomFactor = clampZoomMultiplier(opts && opts.zoomFactor !== undefined ? opts.zoomFactor : 1);
    const clampedDpr = Math.min(2, Math.max(1, Number(opts && opts.dpr) || 1));
    const capReadable = opts && opts.capReadableWidth !== undefined ? Boolean(opts.capReadableWidth) : true;

    const isCompactViewport = contW < 640;
    const padX = isCompactViewport ? 16 : 36;
    const padY = isCompactViewport ? 24 : 44;

    const availW = Math.max(120, contW - padX);
    const availH = Math.max(120, contH - padY);
    const isLandscape = baseW > baseH;

    let fitScale;
    if (mode === 'fit-page') {
      fitScale = Math.min(availW / baseW, availH / baseH);
    } else {
      const maxReadableW = isLandscape ? MAX_READABLE_LANDSCAPE_WIDTH : MAX_READABLE_PORTRAIT_WIDTH;
      const targetW = capReadable ? Math.min(availW, maxReadableW) : availW;
      fitScale = targetW / baseW;
    }

    const rawScale = fitScale * zoomFactor;
    const cssWidth = Math.max(1, Math.round(baseW * rawScale));
    const cssHeight = Math.max(1, Math.round(baseH * rawScale));
    const alignedScale = cssWidth / baseW;
    const pixelWidth = Math.max(1, Math.round(cssWidth * clampedDpr));
    const pixelHeight = Math.max(1, Math.round(cssHeight * clampedDpr));

    return {
      scaleMode: mode,
      zoomFactor,
      zoomPercent: Math.round(zoomFactor * 100),
      isLandscape,
      availWidth: availW,
      availHeight: availH,
      fitScale,
      effectiveScale: alignedScale,
      dpr: clampedDpr,
      cssWidth,
      cssHeight,
      pixelWidth,
      pixelHeight,
      aspectRatio: baseW / baseH
    };
  }

  function sanitizeDownloadFilename(rawTitle) {
    const cleaned = String(rawTitle || 'podha-study-document')
      .replace(/[<>:"/\\|?*\x00-\x1F]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120) || 'podha-study-document';
    return /\.pdf$/i.test(cleaned) ? cleaned : `${cleaned}.pdf`;
  }

  /**
   * Deduplicates reader header subtitle when subject and folder names are identical
   * (e.g. "All Books" + "ALL BOOKS" -> "ALL BOOKS", "General" + "General" -> "General").
   */
  function formatViewerSubtitle(subject, folder) {
    const subj = String(subject || '').trim();
    const fold = String(folder || '').trim();
    if (!subj && !fold) return 'Study Archive';
    if (!subj) return fold;
    if (!fold) return subj;
    const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();
    if (norm(subj) === norm(fold)) {
      return fold;
    }
    return `${subj} · ${fold}`;
  }

  /**
   * Converts PDF.js / network errors into clean student-readable messages,
   * stripping any raw URLs or stream paths so mobile error cards never overflow.
   */
  function formatViewerErrorMessage(err) {
    const status = Number(err && err.status) || 0;
    const rawMsg = String((err && err.message) || '').trim();
    const lower = rawMsg.toLowerCase();

    if (status === 413 || lower.includes('file_too_large') || lower.includes('file is too big')) {
      return 'This document exceeds the Telegram Bot API transfer limit. Use Open via Telegram or Download PDF below.';
    }
    if (status === 429 || lower.includes('too many requests') || lower.includes('rate_limited')) {
      return 'Too many document requests right now. Please wait a moment and try again.';
    }
    if (status === 404) {
      return 'Document could not be found in storage.';
    }
    if (status === 502 || status === 503 || status === 504 || lower.includes('unexpected server response')) {
      const codeMatch = rawMsg.match(/\((\d{3})\)/);
      const code = status || (codeMatch ? Number(codeMatch[1]) : 0);
      return code
        ? `Document storage returned HTTP ${code}. Try Open Native PDF below or retry in a moment.`
        : 'Document storage is temporarily unavailable. Try Open Native PDF below or retry in a moment.';
    }

    const stripped = rawMsg
      .replace(/["']?https?:\/\/[^\s"']+["']?/gi, '')
      .replace(/["']?\/api\/[^\s"']+["']?/gi, '')
      .replace(/\s+while retrieving pdf\s*\.?/gi, '')
      .replace(/\s{2,}/g, ' ')
      .trim();

    return stripped || 'Unable to render PDF preview in browser. Use Open Native PDF or Download PDF below.';
  }

  /**
   * Checks whether an ISO YYYY-MM-DD (or ISO timestamp) addedAt value falls within the last 30 days.
   */
  function isRecentAddedAt(addedAt, nowMs) {
    if (typeof addedAt !== 'string') return false;
    const trimmed = addedAt.trim();
    if (!trimmed) return false;
    const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return false;
    const itemUtc = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12, 0, 0);
    if (!Number.isFinite(itemUtc)) return false;
    const refMs = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now();
    const diffMs = refMs - itemUtc;
    return diffMs >= -36 * 3600 * 1000 && diffMs <= FRESH_WINDOW_DAYS * 86400 * 1000;
  }

  /**
   * Returns subtle Obsidian micro-pill label ('2026–27' or 'New') for fresh catalog items,
   * or null for legacy/older items without year='2026-27' or recent addedAt.
   */
  function getFreshBadgeLabel(file, nowMs) {
    if (!file || typeof file !== 'object') return null;
    const yr = typeof file.year === 'string' ? file.year.trim() : '';
    if (yr === '2026-27') return '2026–27';
    if (isRecentAddedAt(file.addedAt, nowMs)) return 'New';
    return null;
  }

  function isFresh2026Item(file, nowMs) {
    return Boolean(getFreshBadgeLabel(file, nowMs));
  }

  /**
   * Strict XSS-safe DOM builder for the 2026–27 / New micro-pill (createElement + textContent only).
   */
  function createFreshMicroBadge(label) {
    if (!label || typeof document === 'undefined') return null;
    const pill = document.createElement('span');
    pill.className = 'obs-fresh-badge';
    pill.setAttribute('data-fresh-badge', label === '2026–27' ? '2026-27' : 'new');

    const dot = document.createElement('span');
    dot.className = 'obs-fresh-badge-dot';
    dot.setAttribute('aria-hidden', 'true');

    const txt = document.createElement('span');
    txt.textContent = String(label);

    pill.appendChild(dot);
    pill.appendChild(txt);
    return pill;
  }

  // Catalog state
  let allFiles = [];
  let activeSearchQuery = '';
  let activeSubjectFilter = 'all';
  let activeChapterFilter = 'all';
  let activeCollectionMode = 'all';
  let activeFreshOnly = false;
  let currentPage = 1;
  let viewMode = 'list';

  // Continuous PDF Viewer runtime state
  let currentPdfDoc = null;
  let currentLoadingTask = null;
  let currentPdfPage = 1;
  let totalPdfPages = 1;
  let scaleMode = 'fit-width'; // 'fit-width' | 'fit-page'
  let zoomFactor = 1.0;        // 0.5 .. 3.0 multiplier relative to active fit mode
  let currentViewingFileId = null;
  let currentViewingFile = null;
  let viewerSessionId = 0;
  let layoutGeneration = 0;

  // Per-page virtualized state: Map<pageNum, PageSlotState>
  const pageStates = new Map();
  let pageIntersectionObserver = null;
  let viewportResizeObserver = null;
  let resizeDebounceTimer = null;
  let lastObservedWidth = 0;
  let lastObservedHeight = 0;
  let scrollRafId = 0;

  function core() {
    return global.PodhaCore;
  }

  function ensurePdfJsConfigured() {
    const lib = global.pdfjsLib;
    if (!lib) return null;
    if (lib.GlobalWorkerOptions && lib.GlobalWorkerOptions.workerSrc !== PDFJS_WORKER_SRC) {
      lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;
    }
    return lib;
  }

  function syncUrlParams() {
    try {
      const url = new URL(global.location.href);
      const setOrDel = (k, v) => {
        if (v && v !== 'all') url.searchParams.set(k, v);
        else url.searchParams.delete(k);
      };
      setOrDel('q', activeSearchQuery.trim());
      setOrDel('subject', activeSubjectFilter);
      setOrDel('folder', activeChapterFilter);
      setOrDel('collection', activeCollectionMode);
      if (activeFreshOnly) url.searchParams.set('fresh', '1');
      else url.searchParams.delete('fresh');
      url.searchParams.delete('preset');
      if (currentViewingFileId) url.searchParams.set('file', currentViewingFileId);
      else url.searchParams.delete('file');
      const next = url.pathname + (url.search ? url.search : '');
      global.history.replaceState({}, document.title, next);
    } catch (_) {}
  }

  function filterFiles(query, files) {
    const clean = String(query || '').trim().toLowerCase();
    if (!clean) return files;
    const words = clean.split(/\s+/).filter(Boolean);
    return files.filter(file => {
      const hay = `${file.name} ${file.folder} ${file.subject} ${file.year || ''}`.toLowerCase();
      return words.every(w => hay.includes(w));
    });
  }

  function highlightKeywords(escapedText, query) {
    const clean = String(query || '').trim();
    if (!clean) return escapedText;
    const words = clean.split(/\s+/).filter(w => w.length >= 2).map(w => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    if (words.length === 0) return escapedText;
    const regex = new RegExp(`(${words.join('|')})`, 'gi');
    return escapedText.replace(regex, '<mark class="search-highlight">$1</mark>');
  }

  function updateCounters() {
    const c = core();
    const folders = new Set(allFiles.map(f => f.folder));
    const subjects = new Set(allFiles.map(f => f.subject));
    const countMap = {};
    allFiles.forEach(f => { countMap[f.subject] = (countMap[f.subject] || 0) + 1; });

    const set = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = String(val);
    };
    set('statTotalFiles', allFiles.length.toLocaleString());
    set('statTotalFolders', folders.size.toLocaleString());
    set('statTotalSubjectsLabel', `${subjects.size.toLocaleString()} Subjects`);
    set('statBookmarkCount', c.state.bookmarkedIds.size.toLocaleString());
    set('tabBookmarkCount', c.state.bookmarkedIds.size.toLocaleString());
    set('tabRecentCount', c.state.recents.length.toLocaleString());

    set('chipCountAll', allFiles.length.toLocaleString());
    set('chipCountPhysics', (countMap['Physics'] || 0).toLocaleString());
    set('chipCountChemistry', (countMap['Chemistry'] || 0).toLocaleString());
    set('chipCountBiology', (countMap['Biology'] || 0).toLocaleString());
    set('chipCountMathematics', (countMap['Mathematics'] || 0).toLocaleString());
    set('chipCountComputer', (countMap['Computer Applications'] || 0).toLocaleString());
    set('chipCountGeography', (countMap['Geography'] || 0).toLocaleString());
    set('chipCountHistory', (countMap['History & Civics'] || 0).toLocaleString());
    set('chipCountEnglish', (countMap['English'] || 0).toLocaleString());
    set('chipCountRobotics', (countMap['Robotics & AI'] || 0).toLocaleString());
    set('chipCountPrelims', (countMap['Top Schools Prelims'] || 0).toLocaleString());
    set('chipCountBooks', (countMap['All Books'] || 0).toLocaleString());

    const freshCount = allFiles.filter(f => isFresh2026Item(f)).length;
    set('chipCountFresh2027', freshCount.toLocaleString());
    const freshBtn = document.getElementById('fresh2027FilterBtn');
    if (freshBtn) {
      freshBtn.setAttribute('data-has-items', freshCount > 0 ? 'true' : 'false');
    }
  }

  function populateChapterDropdown() {
    const select = document.getElementById('chapterFilterSelect');
    if (!select) return;

    let scoped = activeSubjectFilter === 'all'
      ? allFiles
      : allFiles.filter(f => f.subject === activeSubjectFilter);
    if (activeFreshOnly) {
      scoped = scoped.filter(f => isFresh2026Item(f));
    }

    const folderCounts = new Map();
    scoped.forEach(f => {
      const folder = f.folder || 'General';
      folderCounts.set(folder, (folderCounts.get(folder) || 0) + 1);
    });

    const sorted = Array.from(folderCounts.entries()).sort((a, b) => a[0].localeCompare(b[0]));
    select.innerHTML = '';

    const allOpt = document.createElement('option');
    allOpt.value = 'all';
    allOpt.textContent = activeSubjectFilter === 'all'
      ? `All Chapters & Folders (${sorted.length})`
      : `All ${activeSubjectFilter} Chapters (${sorted.length})`;
    select.appendChild(allOpt);

    sorted.forEach(([folderName, count]) => {
      const opt = document.createElement('option');
      opt.value = folderName;
      const short = folderName.length > 48 ? folderName.slice(0, 45) + '...' : folderName;
      opt.textContent = `${short} (${count})`;
      select.appendChild(opt);
    });

    if (activeChapterFilter !== 'all' && !folderCounts.has(activeChapterFilter)) {
      activeChapterFilter = 'all';
    }
    select.value = activeChapterFilter;
  }

  function applySubjectChipStyles() {
    document.querySelectorAll('.subject-chip').forEach(btn => {
      const active = btn.getAttribute('data-filter') === activeSubjectFilter;
      btn.className = active
        ? 'subject-chip lg-spring shrink-0 min-h-[34px] px-3.5 py-1 rounded-full lg-pill-active text-xs font-semibold whitespace-nowrap'
        : 'subject-chip lg-spring shrink-0 min-h-[34px] px-3.5 py-1 rounded-full obs-chip text-xs font-semibold whitespace-nowrap';
    });
  }

  function applyCollectionTabStyles() {
    document.querySelectorAll('.collection-tab').forEach(btn => {
      const active = btn.getAttribute('data-collection') === activeCollectionMode;
      btn.className = active
        ? 'collection-tab px-3 min-h-[36px] rounded-xl text-xs font-semibold lg-pill-active lg-spring'
        : 'collection-tab px-3 min-h-[36px] rounded-xl text-xs font-semibold obs-chip lg-spring';
    });
  }

  function applyFreshToggleStyles() {
    const freshBtn = document.getElementById('fresh2027FilterBtn');
    if (!freshBtn) return;
    freshBtn.setAttribute('aria-pressed', activeFreshOnly ? 'true' : 'false');
  }

  function renderCatalogItems(items, query) {
    const c = core();
    const container = document.getElementById('catalogDisplayContainer');
    if (!container) return;
    container.innerHTML = '';

    if (items.length === 0) {
      container.className = 'block';
      const empty = document.createElement('div');
      empty.className = 'lg-surface-card rounded-2xl py-14 px-6 text-center space-y-3';
      const h = document.createElement('h3');
      h.className = 'text-base font-bold text-[#f4f5f4]';
      h.textContent = activeFreshOnly
        ? 'No 2026–27 new releases match yet'
        : (activeCollectionMode === 'bookmarks'
          ? 'No saved PDFs yet'
          : (activeCollectionMode === 'recent' ? 'No recently viewed PDFs' : 'No matching study materials'));
      const p = document.createElement('p');
      p.className = 'text-xs text-[#a1a7a5] max-w-md mx-auto';
      p.textContent = 'Try another keyword, clear chapter filters, or browse all materials.';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'lg-spring px-4 py-2 rounded-full btn-ink-primary text-xs font-semibold';
      btn.textContent = 'Reset Filters';
      btn.addEventListener('click', resetAllFilters);
      empty.appendChild(h);
      empty.appendChild(p);
      empty.appendChild(btn);
      container.appendChild(empty);
      return;
    }

    container.className = viewMode === 'grid'
      ? 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5'
      : 'space-y-2';

    items.forEach(file => {
      const saved = c.isBookmarked(file.fileId);
      const safeNameHtml = highlightKeywords(c.escapeHtml(file.name), query);
      const safeFolderHtml = highlightKeywords(c.escapeHtml(file.folder), query);
      const safeSubj = c.escapeHtml(file.subject);

      const card = document.createElement('article');
      if (viewMode === 'grid') {
        card.className = 'lg-surface-content density-card lg-spring rounded-2xl p-4 flex flex-col justify-between cursor-pointer group';
        card.innerHTML = `
          <div>
            <div class="flex items-start justify-between gap-2 mb-2.5">
              <div data-item-badges class="flex items-center gap-1.5 flex-wrap min-w-0">
                <span class="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#a1a7a5] bg-white/[0.05] px-2.5 py-0.5 rounded-full border border-white/10">
                  <span class="subj-dot" data-subj="${safeSubj}"></span>
                  <span>${safeSubj}</span>
                </span>
              </div>
              <button type="button" data-bookmark-btn="true" class="lg-spring p-1.5 rounded-lg border shrink-0 ${saved ? 'bg-[#14b8a6]/15 border-[#14b8a6]/40 text-[#2dd4bf]' : 'bg-[#101314] border-white/15 text-[#6d7572] hover:text-[#f4f5f4]'}" title="${saved ? 'Remove bookmark' : 'Save PDF'}" aria-label="${saved ? 'Remove bookmark' : 'Save PDF'}">
                <svg class="w-3.5 h-3.5" fill="${saved ? 'currentColor' : 'none'}" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z"/></svg>
              </button>
            </div>
            <h3 class="text-sm font-semibold text-[#f4f5f4] group-hover:text-white transition line-clamp-2 leading-snug">${safeNameHtml}</h3>
            <div class="text-xs text-[#6d7572] mt-1.5 truncate">${safeFolderHtml}</div>
          </div>
          <div class="pt-3 border-t border-white/[0.08] mt-3.5 flex items-center justify-between gap-2">
            <span class="text-[10px] font-mono text-[#6d7572]">PDF</span>
            <span class="inline-flex items-center px-3 py-1.5 btn-ink-primary rounded-full text-xs font-semibold">Read PDF</span>
          </div>
        `;
      } else {
        card.className = 'lg-surface-content density-row lg-spring flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 px-4 py-3 rounded-2xl cursor-pointer group';
        card.innerHTML = `
          <div class="flex items-start gap-3 min-w-0 flex-1">
            <div class="w-8 h-8 rounded-lg bg-white/[0.05] text-[#a1a7a5] border border-white/10 flex items-center justify-center shrink-0 mt-0.5">
              <svg class="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M7 21h10a2 2 0 002-2V9.414a1 1 0 00-.293-.707l-5.414-5.414A1 1 0 0012.586 3H7a2 2 0 00-2 2v14a2 2 0 002 2z"/></svg>
            </div>
            <div class="min-w-0 flex-1">
              <div data-item-badges class="flex items-center gap-2 flex-wrap">
                <span class="text-sm font-semibold text-[#f4f5f4] group-hover:text-white transition break-words">${safeNameHtml}</span>
                <span class="inline-flex items-center gap-1.5 text-[10px] font-semibold text-[#a1a7a5] bg-white/[0.05] px-2 py-0.5 rounded-full border border-white/10 shrink-0"><span class="subj-dot" data-subj="${safeSubj}"></span>${safeSubj}</span>
              </div>
              <div class="mt-0.5 text-xs text-[#6d7572] truncate">${safeFolderHtml}</div>
            </div>
          </div>
          <div class="flex items-center justify-between sm:justify-end gap-2 shrink-0 pt-2 sm:pt-0 border-t sm:border-t-0 border-white/[0.07]">
            <button type="button" data-bookmark-btn="true" class="lg-spring min-w-[38px] min-h-[38px] flex items-center justify-center rounded-lg border ${saved ? 'bg-[#14b8a6]/15 border-[#14b8a6]/40 text-[#2dd4bf]' : 'bg-[#101314] border-white/15 text-[#6d7572] hover:text-[#f4f5f4]'}" title="${saved ? 'Remove bookmark' : 'Save PDF'}" aria-label="${saved ? 'Remove bookmark' : 'Save PDF'}">
              <svg class="w-4 h-4" fill="${saved ? 'currentColor' : 'none'}" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z"/></svg>
            </button>
            <span class="inline-flex items-center justify-center min-h-[38px] px-3.5 py-1.5 btn-ink-primary rounded-full text-xs font-semibold">Read PDF</span>
          </div>
        `;
      }

      const freshBadgeLabel = getFreshBadgeLabel(file);
      if (freshBadgeLabel) {
        const badgeContainer = card.querySelector('[data-item-badges]');
        const badgeNode = createFreshMicroBadge(freshBadgeLabel);
        if (badgeContainer && badgeNode) {
          badgeContainer.appendChild(badgeNode);
        }
      }

      card.addEventListener('click', () => openSecureViewer(file.fileId, file.name, file.folder, file.subject));
      const bmBtn = card.querySelector('[data-bookmark-btn]');
      if (bmBtn) {
        bmBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          c.toggleBookmark(file.fileId, file.name);
        });
      }
      container.appendChild(card);
    });
  }

  function applyFiltersAndRender() {
    const c = core();
    let candidates = allFiles;
    if (activeCollectionMode === 'bookmarks') {
      candidates = allFiles.filter(f => c.isBookmarked(f.fileId));
    } else if (activeCollectionMode === 'recent') {
      const byId = new Map(allFiles.map(f => [f.fileId, f]));
      candidates = c.state.recents.map(r => byId.get(r.fileId) || {
        id: r.fileId,
        fileId: r.fileId,
        name: r.name,
        folder: r.folder,
        subject: r.subject,
        year: r.year || null,
        addedAt: r.addedAt || null
      });
    }

    if (activeFreshOnly) {
      candidates = candidates.filter(f => isFresh2026Item(f));
    }
    if (activeSubjectFilter !== 'all') {
      candidates = candidates.filter(f => f.subject === activeSubjectFilter);
    }
    if (activeChapterFilter !== 'all') {
      candidates = candidates.filter(f => (f.folder || 'General') === activeChapterFilter);
    }

    const filtered = filterFiles(activeSearchQuery, candidates);

    const resetBtn = document.getElementById('resetFiltersBtn');
    const hasFilters = Boolean(activeSearchQuery.trim() || activeSubjectFilter !== 'all' || activeChapterFilter !== 'all' || activeCollectionMode !== 'all' || activeFreshOnly);
    if (resetBtn) resetBtn.classList.toggle('hidden', !hasFilters);

    const totalPages = Math.max(1, Math.ceil(filtered.length / ITEMS_PER_PAGE));
    if (currentPage > totalPages) currentPage = totalPages;
    const startIdx = (currentPage - 1) * ITEMS_PER_PAGE;
    const pageItems = filtered.slice(startIdx, startIdx + ITEMS_PER_PAGE);

    const countText = document.getElementById('resultsCountText');
    if (countText) {
      countText.textContent = filtered.length === 0
        ? '0 matching documents'
        : `Showing ${startIdx + 1}–${Math.min(startIdx + ITEMS_PER_PAGE, filtered.length)} of ${filtered.length.toLocaleString()} documents`;
    }

    const pag = document.getElementById('paginationContainer');
    const pagInfo = document.getElementById('paginationInfo');
    const pageInd = document.getElementById('pageIndicator');
    const prevBtn = document.getElementById('prevPageBtn');
    const nextBtn = document.getElementById('nextPageBtn');
    if (pag) pag.classList.toggle('hidden', filtered.length <= ITEMS_PER_PAGE);
    if (pagInfo) pagInfo.textContent = `Showing ${startIdx + 1} to ${Math.min(startIdx + ITEMS_PER_PAGE, filtered.length)} of ${filtered.length.toLocaleString()}`;
    if (pageInd) pageInd.textContent = `Page ${currentPage} / ${totalPages}`;
    if (prevBtn) prevBtn.disabled = currentPage <= 1;
    if (nextBtn) nextBtn.disabled = currentPage >= totalPages;

    renderCatalogItems(pageItems, activeSearchQuery);
  }

  function resetAllFilters() {
    activeSearchQuery = '';
    activeSubjectFilter = 'all';
    activeChapterFilter = 'all';
    activeCollectionMode = 'all';
    activeFreshOnly = false;
    currentPage = 1;
    const input = document.getElementById('searchInput');
    if (input) input.value = '';
    const clearBtn = document.getElementById('clearSearchBtn');
    if (clearBtn) clearBtn.classList.add('hidden');
    applyCollectionTabStyles();
    applyFreshToggleStyles();
    applySubjectChipStyles();
    populateChapterDropdown();
    applyFiltersAndRender();
    syncUrlParams();
  }

  // ==========================================================================
  // CONTINUOUS MULTI-PAGE CANVAS PDF ENGINE
  // ==========================================================================

  function updateViewerBookmarkButton() {
    const c = core();
    const btn = document.getElementById('viewerBookmarkBtn');
    const label = document.getElementById('viewerBookmarkLabel');
    if (!btn || !currentViewingFileId) return;
    const saved = c.isBookmarked(currentViewingFileId);
    if (label) label.textContent = saved ? 'Saved' : 'Save';
    btn.classList.toggle('text-[#2dd4bf]', saved);
    btn.classList.toggle('border-[#14b8a6]/40', saved);
  }

  function setStreamActionLinks(streamHref, fileName) {
    const safeHref = streamHref || '#';
    const dlName = sanitizeDownloadFilename(fileName);
    const dlLink = document.getElementById('viewerDownloadLink');
    const nativeLink = document.getElementById('viewerOpenNativeLink');
    const fbDlLink = document.getElementById('fallbackDownloadLink');
    const fbNativeLink = document.getElementById('fallbackOpenNativeLink');

    if (dlLink) {
      dlLink.href = safeHref;
      dlLink.setAttribute('download', dlName);
    }
    if (nativeLink) {
      nativeLink.href = safeHref;
    }
    if (fbDlLink) {
      fbDlLink.href = safeHref;
      fbDlLink.setAttribute('download', dlName);
    }
    if (fbNativeLink) {
      fbNativeLink.href = safeHref;
    }
  }

  function updateProgressBar(percent, visible) {
    const track = document.getElementById('viewerProgressTrack');
    const fill = document.getElementById('viewerProgressFill');
    if (!track || !fill) return;
    track.classList.toggle('hidden', !visible);
    const clamped = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
    fill.style.width = `${clamped}%`;
  }

  function syncToolbarReadout() {
    const inp = document.getElementById('currentPageInput');
    const tot = document.getElementById('totalPagesSpan');
    const prev = document.getElementById('viewerPrevPageBtn');
    const next = document.getElementById('viewerNextPageBtn');
    const zoomEl = document.getElementById('zoomLevelDisplay');
    const fitWidthBtn = document.getElementById('viewerFitWidthBtn');
    const fitPageBtn = document.getElementById('viewerFitPageBtn');
    const zoomOutBtn = document.getElementById('viewerZoomOutBtn');
    const zoomInBtn = document.getElementById('viewerZoomInBtn');

    if (inp && document.activeElement !== inp) {
      inp.value = String(currentPdfPage);
    }
    if (inp) inp.max = String(totalPdfPages);
    if (tot) tot.textContent = String(totalPdfPages);
    if (prev) prev.disabled = !currentPdfDoc || currentPdfPage <= 1;
    if (next) next.disabled = !currentPdfDoc || currentPdfPage >= totalPdfPages;
    if (zoomEl) zoomEl.textContent = `${Math.round(zoomFactor * 100)}%`;
    if (zoomOutBtn) zoomOutBtn.disabled = !currentPdfDoc || zoomFactor <= MIN_ZOOM_FACTOR + 0.001;
    if (zoomInBtn) zoomInBtn.disabled = !currentPdfDoc || zoomFactor >= MAX_ZOOM_FACTOR - 0.001;

    const isAutoZoom = Math.abs(zoomFactor - 1.0) < 0.01;
    if (fitWidthBtn) {
      fitWidthBtn.setAttribute('data-scale-active', String(scaleMode === 'fit-width' && isAutoZoom));
    }
    if (fitPageBtn) {
      fitPageBtn.setAttribute('data-scale-active', String(scaleMode === 'fit-page' && isAutoZoom));
    }
  }

  function releaseCanvasElement(canvas) {
    if (!canvas) return;
    try {
      canvas.width = 1;
      canvas.height = 1;
      if (canvas.parentNode) canvas.parentNode.removeChild(canvas);
    } catch (_) {}
  }

  function destroyActivePdfResources() {
    layoutGeneration++;
    if (resizeDebounceTimer) {
      clearTimeout(resizeDebounceTimer);
      resizeDebounceTimer = null;
    }
    if (scrollRafId && global.cancelAnimationFrame) {
      global.cancelAnimationFrame(scrollRafId);
      scrollRafId = 0;
    }
    if (pageIntersectionObserver) {
      try { pageIntersectionObserver.disconnect(); } catch (_) {}
      pageIntersectionObserver = null;
    }
    pageStates.forEach(state => {
      if (state.renderTask) {
        try { state.renderTask.cancel(); } catch (_) {}
        state.renderTask = null;
      }
      if (state.scratchCanvas) {
        releaseCanvasElement(state.scratchCanvas);
        state.scratchCanvas = null;
      }
      if (state.canvasEl) {
        releaseCanvasElement(state.canvasEl);
        state.canvasEl = null;
      }
    });
    pageStates.clear();

    const stack = document.getElementById('pdfPagesStack');
    if (stack) stack.innerHTML = '';

    const prevTask = currentLoadingTask;
    const prevDoc = currentPdfDoc;
    currentLoadingTask = null;
    currentPdfDoc = null;

    if (prevTask && typeof prevTask.destroy === 'function') {
      try { Promise.resolve(prevTask.destroy()).catch(() => {}); } catch (_) {}
    }
    if (prevDoc && typeof prevDoc.destroy === 'function') {
      try { Promise.resolve(prevDoc.destroy()).catch(() => {}); } catch (_) {}
    }
  }

  function getViewportDimensions() {
    const vp = document.getElementById('viewerBodyViewport');
    const width = (vp && vp.clientWidth) ? vp.clientWidth : Math.min((global.innerWidth || 1024) - 24, 1100);
    const height = (vp && vp.clientHeight) ? vp.clientHeight : Math.max(360, (global.innerHeight || 768) - 130);
    const dpr = Math.min(2, Math.max(1, global.devicePixelRatio || 1));
    return { width, height, dpr };
  }

  function computeSlotLayoutForState(state, vpDims) {
    return computePdfPageLayout({
      intrinsicWidth: state.intrinsicWidth,
      intrinsicHeight: state.intrinsicHeight,
      containerWidth: vpDims.width,
      containerHeight: vpDims.height,
      scaleMode: scaleMode,
      zoomFactor: zoomFactor,
      dpr: vpDims.dpr,
      capReadableWidth: true
    });
  }

  function applySlotCssSize(state, layout) {
    state.layout = layout;
    if (state.slotEl) {
      state.slotEl.style.width = `${layout.cssWidth}px`;
      state.slotEl.style.height = `${layout.cssHeight}px`;
    }
  }

  function evictFarOffscreenCanvases() {
    if (totalPdfPages < EVICT_MIN_DOC_PAGES) return;
    pageStates.forEach((state, pageNum) => {
      if (state.isIntersecting) return;
      if (Math.abs(pageNum - currentPdfPage) <= EVICT_PAGE_DISTANCE) return;
      if (state.renderTask) {
        try { state.renderTask.cancel(); } catch (_) {}
        state.renderTask = null;
      }
      if (state.canvasEl) {
        releaseCanvasElement(state.canvasEl);
        state.canvasEl = null;
        state.renderedKey = '';
        if (state.slotEl) state.slotEl.setAttribute('data-rendered', 'false');
      }
    });
  }

  async function renderPageSlot(pageNum) {
    const doc = currentPdfDoc;
    const sessionAtStart = viewerSessionId;
    const genAtStart = layoutGeneration;
    const state = pageStates.get(pageNum);
    if (!doc || !state || !state.slotEl) return;

    const targetLayout = state.layout || computeSlotLayoutForState(state, getViewportDimensions());
    const targetKey = `${targetLayout.pixelWidth}x${targetLayout.pixelHeight}`;
    if (state.renderedKey === targetKey && state.canvasEl) return;
    if (state.renderTask && state.inFlightKey === targetKey) return;

    if (state.renderTask) {
      try { state.renderTask.cancel(); } catch (_) {}
      state.renderTask = null;
    }

    state.inFlightKey = targetKey;

    try {
      const page = await doc.getPage(pageNum);
      if (viewerSessionId !== sessionAtStart || currentPdfDoc !== doc) return;

      // Verify exact intrinsic page dimensions (handles mixed portrait/landscape PDFs seamlessly)
      const unitVp = page.getViewport({ scale: 1 });
      const dimsChanged =
        !state.knownIntrinsic ||
        Math.abs(unitVp.width - state.intrinsicWidth) > 0.5 ||
        Math.abs(unitVp.height - state.intrinsicHeight) > 0.5;

      if (dimsChanged) {
        state.intrinsicWidth = unitVp.width;
        state.intrinsicHeight = unitVp.height;
        state.knownIntrinsic = true;
        applySlotCssSize(state, computeSlotLayoutForState(state, getViewportDimensions()));
      }

      if (genAtStart !== layoutGeneration && !state.isIntersecting) return;
      const layout = state.layout;
      const exactKey = `${layout.pixelWidth}x${layout.pixelHeight}`;
      if (state.renderedKey === exactKey && state.canvasEl) return;

      // Render onto an offscreen canvas first so zoom/resize swaps smoothly with zero blank flash
      const nextCanvas = document.createElement('canvas');
      nextCanvas.width = layout.pixelWidth;
      nextCanvas.height = layout.pixelHeight;
      nextCanvas.style.width = `${layout.cssWidth}px`;
      nextCanvas.style.height = `${layout.cssHeight}px`;

      const ctx = nextCanvas.getContext('2d', { alpha: false });
      if (!ctx) return;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, nextCanvas.width, nextCanvas.height);

      const renderViewport = page.getViewport({ scale: layout.effectiveScale });
      const transform = layout.dpr !== 1
        ? [layout.dpr, 0, 0, layout.dpr, 0, 0]
        : null;

      state.scratchCanvas = nextCanvas;
      const task = page.render({
        canvasContext: ctx,
        viewport: renderViewport,
        transform: transform
      });
      state.renderTask = task;

      await task.promise;

      if (viewerSessionId !== sessionAtStart || currentPdfDoc !== doc || state.renderTask !== task) {
        releaseCanvasElement(nextCanvas);
        return;
      }

      state.renderTask = null;
      state.scratchCanvas = null;
      state.inFlightKey = '';

      const prevCanvas = state.canvasEl;
      state.canvasEl = nextCanvas;
      state.renderedKey = exactKey;
      state.slotEl.appendChild(nextCanvas);
      state.slotEl.setAttribute('data-rendered', 'true');
      if (prevCanvas && prevCanvas !== nextCanvas) {
        releaseCanvasElement(prevCanvas);
      }

      evictFarOffscreenCanvases();
    } catch (err) {
      if (state.scratchCanvas) {
        releaseCanvasElement(state.scratchCanvas);
        state.scratchCanvas = null;
      }
      state.renderTask = null;
      state.inFlightKey = '';
      // Ignore expected RenderingCancelledException during fast scroll/zoom
      const errName = String((err && err.name) || '');
      if (errName === 'RenderingCancelledException') return;
    }
  }

  function relayoutAllPagesPreservingScroll() {
    if (!currentPdfDoc || pageStates.size === 0) return;
    const vp = document.getElementById('viewerBodyViewport');
    if (!vp) return;

    // Capture scroll anchor relative to the currently active page slot
    const anchorPage = currentPdfPage;
    const anchorState = pageStates.get(anchorPage);
    let anchorRatio = 0;
    if (anchorState && anchorState.slotEl && anchorState.slotEl.offsetHeight > 0) {
      anchorRatio = (vp.scrollTop - anchorState.slotEl.offsetTop) / anchorState.slotEl.offsetHeight;
    }

    layoutGeneration++;
    const vpDims = getViewportDimensions();
    lastObservedWidth = vpDims.width;
    lastObservedHeight = vpDims.height;

    pageStates.forEach(state => {
      if (state.renderTask) {
        try { state.renderTask.cancel(); } catch (_) {}
        state.renderTask = null;
      }
      applySlotCssSize(state, computeSlotLayoutForState(state, vpDims));
    });

    // Restore scroll position so the active page stays anchored in place
    if (anchorState && anchorState.slotEl) {
      const nextTop = anchorState.slotEl.offsetTop + anchorRatio * anchorState.slotEl.offsetHeight;
      vp.scrollTop = Math.max(0, Math.round(nextTop));
    }

    syncToolbarReadout();

    // Prioritize rendering the active page first, then all visible/nearby pages
    if (anchorState) {
      renderPageSlot(anchorPage);
    }
    pageStates.forEach((state, pageNum) => {
      if (pageNum !== anchorPage && state.isIntersecting) {
        renderPageSlot(pageNum);
      }
    });
  }

  function updateVisiblePageFromScroll() {
    if (!currentPdfDoc || pageStates.size === 0) return;
    const vp = document.getElementById('viewerBodyViewport');
    if (!vp) return;

    let bestPage = currentPdfPage;
    if (vp.scrollHeight - (vp.scrollTop + vp.clientHeight) <= 6) {
      bestPage = totalPdfPages;
    } else {
      const probeY = vp.scrollTop + Math.min(vp.clientHeight * 0.36, 260);
      let closestDist = Infinity;
      pageStates.forEach((state, pageNum) => {
        const el = state.slotEl;
        if (!el) return;
        const top = el.offsetTop;
        const bottom = top + el.offsetHeight;
        if (probeY >= top && probeY <= bottom) {
          bestPage = pageNum;
          closestDist = -1;
        } else if (closestDist >= 0) {
          const dist = probeY < top ? (top - probeY) : (probeY - bottom);
          if (dist < closestDist) {
            closestDist = dist;
            bestPage = pageNum;
          }
        }
      });
    }

    if (bestPage !== currentPdfPage) {
      currentPdfPage = bestPage;
      syncToolbarReadout();
      evictFarOffscreenCanvases();
    }
  }

  function jumpToPdfPage(targetPage, behavior) {
    if (!currentPdfDoc) return;
    const clamped = Math.max(1, Math.min(totalPdfPages, Math.floor(Number(targetPage) || 1)));
    const state = pageStates.get(clamped);
    const vp = document.getElementById('viewerBodyViewport');
    if (!state || !state.slotEl || !vp) return;

    currentPdfPage = clamped;
    syncToolbarReadout();
    renderPageSlot(clamped);

    const padTop = vp.clientWidth < 640 ? 10 : 16;
    const targetTop = Math.max(0, state.slotEl.offsetTop - padTop);
    try {
      vp.scrollTo({ top: targetTop, behavior: behavior || 'smooth' });
    } catch (_) {
      vp.scrollTop = targetTop;
    }
  }

  function setViewerScaleMode(nextMode, nextZoom) {
    scaleMode = nextMode === 'fit-page' ? 'fit-page' : 'fit-width';
    zoomFactor = clampZoomMultiplier(nextZoom !== undefined ? nextZoom : 1.0);
    relayoutAllPagesPreservingScroll();
  }

  function stepViewerZoom(direction) {
    if (!currentPdfDoc) return;
    let nextZoom = zoomFactor;
    if (direction > 0) {
      const higher = ZOOM_STEPS.find(s => s > zoomFactor + 0.02);
      nextZoom = higher !== undefined ? higher : MAX_ZOOM_FACTOR;
    } else {
      for (let i = ZOOM_STEPS.length - 1; i >= 0; i--) {
        if (ZOOM_STEPS[i] < zoomFactor - 0.02) {
          nextZoom = ZOOM_STEPS[i];
          break;
        }
      }
      if (nextZoom === zoomFactor) nextZoom = MIN_ZOOM_FACTOR;
    }
    zoomFactor = clampZoomMultiplier(nextZoom);
    relayoutAllPagesPreservingScroll();
  }

  async function probeRemainingPageDimensionsInBackground(doc, sessionToken, total) {
    // Background-probe up to 80 pages in small batches so mixed portrait/landscape PDFs get exact scrollbar offsets early
    const maxPreProbe = Math.min(total, 80);
    const batchSize = 8;
    for (let start = 2; start <= maxPreProbe; start += batchSize) {
      if (viewerSessionId !== sessionToken || currentPdfDoc !== doc) return;
      const batch = [];
      for (let p = start; p < start + batchSize && p <= maxPreProbe; p++) {
        const st = pageStates.get(p);
        if (st && !st.knownIntrinsic) {
          batch.push(
            doc.getPage(p).then(page => ({ p, vp: page.getViewport({ scale: 1 }) })).catch(() => null)
          );
        }
      }
      if (batch.length === 0) continue;
      const results = await Promise.all(batch);
      if (viewerSessionId !== sessionToken || currentPdfDoc !== doc) return;

      const vpDims = getViewportDimensions();
      results.forEach(item => {
        if (!item) return;
        const st = pageStates.get(item.p);
        if (!st) return;
        const changed =
          Math.abs(item.vp.width - st.intrinsicWidth) > 0.5 ||
          Math.abs(item.vp.height - st.intrinsicHeight) > 0.5;
        st.intrinsicWidth = item.vp.width;
        st.intrinsicHeight = item.vp.height;
        st.knownIntrinsic = true;
        if (changed) {
          applySlotCssSize(st, computeSlotLayoutForState(st, vpDims));
        }
      });
    }
  }

  async function mountContinuousPdfDocument(doc, sessionToken) {
    const stack = document.getElementById('pdfPagesStack');
    const vp = document.getElementById('viewerBodyViewport');
    if (!stack || !vp) return;

    stack.innerHTML = '';
    vp.scrollTop = 0;
    vp.scrollLeft = 0;

    totalPdfPages = Math.max(1, doc.numPages || 1);
    currentPdfPage = 1;

    // Inspect Page 1 intrinsic dimensions immediately for instant CLS-free slot sizing
    const firstPage = await doc.getPage(1);
    if (viewerSessionId !== sessionToken || currentPdfDoc !== doc) return;
    const firstUnitVp = firstPage.getViewport({ scale: 1 });

    const vpDims = getViewportDimensions();
    lastObservedWidth = vpDims.width;
    lastObservedHeight = vpDims.height;

    const frag = document.createDocumentFragment();
    for (let pageNum = 1; pageNum <= totalPdfPages; pageNum++) {
      const slot = document.createElement('div');
      slot.className = 'pdf-page-slot';
      slot.setAttribute('data-page-num', String(pageNum));
      slot.setAttribute('data-rendered', 'false');

      const badge = document.createElement('span');
      badge.className = 'pdf-page-placeholder-badge';
      badge.textContent = `Page ${pageNum}`;
      slot.appendChild(badge);

      const state = {
        pageNum,
        slotEl: slot,
        canvasEl: null,
        scratchCanvas: null,
        intrinsicWidth: firstUnitVp.width,
        intrinsicHeight: firstUnitVp.height,
        knownIntrinsic: pageNum === 1,
        layout: null,
        renderedKey: '',
        inFlightKey: '',
        renderTask: null,
        isIntersecting: pageNum <= 2
      };

      applySlotCssSize(state, computeSlotLayoutForState(state, vpDims));
      pageStates.set(pageNum, state);
      frag.appendChild(slot);
    }

    stack.appendChild(frag);
    syncToolbarReadout();

    // Observe slots inside #viewerBodyViewport for lazy virtualized rendering
    if (typeof global.IntersectionObserver === 'function') {
      pageIntersectionObserver = new global.IntersectionObserver((entries) => {
        if (viewerSessionId !== sessionToken || currentPdfDoc !== doc) return;
        entries.forEach(entry => {
          const num = Number(entry.target.getAttribute('data-page-num'));
          const st = pageStates.get(num);
          if (!st) return;
          st.isIntersecting = Boolean(entry.isIntersecting);
          if (entry.isIntersecting) {
            renderPageSlot(num);
          } else if (st.renderTask) {
            // Cancel offscreen in-flight render during rapid scrollbar scrubbing
            try { st.renderTask.cancel(); } catch (_) {}
            st.renderTask = null;
          }
        });
      }, {
        root: vp,
        rootMargin: LAZY_ROOT_MARGIN,
        threshold: 0.01
      });

      pageStates.forEach(st => {
        pageIntersectionObserver.observe(st.slotEl);
      });
    }

    // Render Page 1 immediately so first paint never waits on observer microtasks;
    // remaining pages discover their intrinsic dimensions lazily via IntersectionObserver
    // so 40+ MiB textbooks with disableAutoFetch:true do not pre-fetch dozens of chunks upfront.
    await renderPageSlot(1);
    if (totalPdfPages >= 2 && viewerSessionId === sessionToken) {
      renderPageSlot(2);
    }
  }

  function showFallbackViewer(fileId, title, folder, error, telegramLink) {
    const overlay = document.getElementById('viewerLoadingOverlay');
    const canvasWrapper = document.getElementById('canvasWrapper');
    const fallback = document.getElementById('viewerFallbackContainer');
    const large = document.getElementById('viewerLargeFileContainer');
    const toolbar = document.getElementById('viewerToolbar');
    updateProgressBar(0, false);
    if (overlay) overlay.classList.add('hidden');
    if (canvasWrapper) canvasWrapper.classList.add('hidden');
    if (toolbar) toolbar.classList.add('opacity-40', 'pointer-events-none');
    if (large) large.classList.add('hidden');

    const t = document.getElementById('fallbackDocTitle');
    const f = document.getElementById('fallbackDocFolder');
    const d = document.getElementById('fallbackErrorDetail');
    const idEl = document.getElementById('fallbackFileIdDisplay');
    const tg = document.getElementById('fallbackTelegramLink');
    if (t) t.textContent = title || 'Document Stream';
    if (f) f.textContent = folder || 'Curated Material';
    if (d) d.textContent = formatViewerErrorMessage(error);
    if (idEl) idEl.textContent = `ID: ${fileId}`;
    if (tg) {
      if (telegramLink && telegramLink.startsWith('https://t.me/')) {
        tg.href = telegramLink;
        tg.classList.remove('hidden');
      } else {
        tg.classList.add('hidden');
      }
    }
    if (fallback) fallback.classList.remove('hidden');
  }

  async function openSecureViewer(fileId, title, folder, subject) {
    const c = core();
    const modal = document.getElementById('secureViewerModal');
    const titleEl = document.getElementById('viewerModalTitle');
    const idBadge = document.getElementById('viewerFileIdBadge');
    const overlay = document.getElementById('viewerLoadingOverlay');
    const statusMsg = document.getElementById('viewerStatusMessage');
    const subStatus = document.getElementById('viewerSubStatus');
    const canvasWrapper = document.getElementById('canvasWrapper');
    const fallback = document.getElementById('viewerFallbackContainer');
    const large = document.getElementById('viewerLargeFileContainer');
    const toolbar = document.getElementById('viewerToolbar');
    const vp = document.getElementById('viewerBodyViewport');
    if (!modal) return;

    destroyActivePdfResources();
    const sessionToken = ++viewerSessionId;

    currentViewingFileId = fileId;
    currentViewingFile = {
      fileId,
      name: title || 'Document Preview',
      folder: folder || 'General',
      subject: subject || 'General'
    };
    scaleMode = 'fit-width';
    zoomFactor = 1.0;
    currentPdfPage = 1;
    totalPdfPages = 1;

    const streamUrl = `${c.API_BASE}/api/stream/${encodeURIComponent(fileId)}`;
    setStreamActionLinks(streamUrl, currentViewingFile.name);

    c.recordRecentlyViewed(currentViewingFile);
    updateViewerBookmarkButton();
    syncUrlParams();

    if (titleEl) titleEl.textContent = currentViewingFile.name;
    if (idBadge) idBadge.textContent = formatViewerSubtitle(currentViewingFile.subject, currentViewingFile.folder);

    modal.classList.remove('hidden');
    document.body.classList.add('overflow-hidden', 'pdf-viewer-open');
    if (overlay) overlay.classList.remove('hidden');
    if (fallback) fallback.classList.add('hidden');
    if (large) large.classList.add('hidden');
    if (canvasWrapper) canvasWrapper.classList.remove('hidden');
    if (toolbar) toolbar.classList.remove('opacity-40', 'pointer-events-none');
    if (statusMsg) statusMsg.textContent = 'Streaming document pages...';
    if (subStatus) subStatus.textContent = 'Fetching initial PDF range chunks';
    updateProgressBar(14, true);
    syncToolbarReadout();

    if (vp && typeof vp.focus === 'function') {
      try { vp.focus({ preventScroll: true }); } catch (_) {}
    }

    const resolvedTg = c.state.publicConfig.telegramChannelLink;

    try {
      const pdfjsLib = ensurePdfJsConfigured();
      if (!pdfjsLib) {
        throw new Error('Self-hosted PDF engine could not be initialized.');
      }

      const loadingTask = pdfjsLib.getDocument({
        url: streamUrl,
        withCredentials: true,
        isEvalSupported: false,
        rangeChunkSize: PDF_RANGE_CHUNK_SIZE,
        disableRange: false,
        disableStream: false,
        disableAutoFetch: true
      });
      currentLoadingTask = loadingTask;

      loadingTask.onProgress = (prog) => {
        if (viewerSessionId !== sessionToken) return;
        const total = (prog && prog.total) || 0;
        const loaded = (prog && prog.loaded) || 0;
        if (total > 0 && loaded >= 0) {
          const pct = Math.min(95, Math.max(18, Math.round((loaded / total) * 100)));
          updateProgressBar(pct, true);
          if (subStatus) {
            const mbLoaded = (loaded / (1024 * 1024)).toFixed(1);
            const mbTotal = (total / (1024 * 1024)).toFixed(1);
            subStatus.textContent = `${mbLoaded} / ${mbTotal} MB`;
          }
        }
      };

      const doc = await loadingTask.promise;
      if (viewerSessionId !== sessionToken) {
        try { Promise.resolve(doc.destroy()).catch(() => {}); } catch (_) {}
        return;
      }

      currentPdfDoc = doc;
      updateProgressBar(100, true);
      await mountContinuousPdfDocument(doc, sessionToken);
      if (viewerSessionId !== sessionToken) return;

      if (overlay) overlay.classList.add('hidden');
      setTimeout(() => {
        if (viewerSessionId === sessionToken) updateProgressBar(0, false);
      }, 240);
    } catch (err) {
      if (viewerSessionId !== sessionToken) return;
      showFallbackViewer(fileId, title, folder, err, resolvedTg);
    }
  }

  function closeSecureViewer() {
    viewerSessionId++;
    destroyActivePdfResources();
    updateProgressBar(0, false);
    const modal = document.getElementById('secureViewerModal');
    if (modal) modal.classList.add('hidden');
    document.body.classList.remove('overflow-hidden', 'pdf-viewer-open');
    currentViewingFileId = null;
    currentViewingFile = null;
    syncUrlParams();
  }

  function attachViewerObserversAndControls() {
    const c = core();
    const viewerModal = document.getElementById('secureViewerModal');
    const vp = document.getElementById('viewerBodyViewport');

    document.querySelectorAll('[data-close-viewer]').forEach(b => {
      b.addEventListener('click', closeSecureViewer);
    });
    if (viewerModal) {
      viewerModal.addEventListener('click', (e) => {
        if (e.target === viewerModal) closeSecureViewer();
      });
    }

    const vBm = document.getElementById('viewerBookmarkBtn');
    if (vBm) {
      vBm.addEventListener('click', () => {
        if (currentViewingFileId) {
          c.toggleBookmark(currentViewingFileId, currentViewingFile && currentViewingFile.name);
        }
      });
    }

    const vPrev = document.getElementById('viewerPrevPageBtn');
    if (vPrev) {
      vPrev.addEventListener('click', () => {
        if (currentPdfDoc && currentPdfPage > 1) jumpToPdfPage(currentPdfPage - 1, 'smooth');
      });
    }

    const vNext = document.getElementById('viewerNextPageBtn');
    if (vNext) {
      vNext.addEventListener('click', () => {
        if (currentPdfDoc && currentPdfPage < totalPdfPages) jumpToPdfPage(currentPdfPage + 1, 'smooth');
      });
    }

    const vPageInp = document.getElementById('currentPageInput');
    if (vPageInp) {
      const commitPageJump = () => {
        const n = parseInt(vPageInp.value, 10);
        if (!Number.isNaN(n) && n >= 1 && n <= totalPdfPages) {
          jumpToPdfPage(n, 'smooth');
        } else {
          vPageInp.value = String(currentPdfPage);
        }
      };
      vPageInp.addEventListener('change', commitPageJump);
      vPageInp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          commitPageJump();
          vPageInp.blur();
        }
      });
    }

    const vZoomOut = document.getElementById('viewerZoomOutBtn');
    if (vZoomOut) vZoomOut.addEventListener('click', () => stepViewerZoom(-1));

    const vZoomIn = document.getElementById('viewerZoomInBtn');
    if (vZoomIn) vZoomIn.addEventListener('click', () => stepViewerZoom(1));

    const vZoomReset = document.getElementById('zoomLevelDisplay');
    if (vZoomReset) vZoomReset.addEventListener('click', () => setViewerScaleMode('fit-width', 1.0));

    const vFitWidth = document.getElementById('viewerFitWidthBtn');
    if (vFitWidth) vFitWidth.addEventListener('click', () => setViewerScaleMode('fit-width', 1.0));

    const vFitPage = document.getElementById('viewerFitPageBtn');
    if (vFitPage) vFitPage.addEventListener('click', () => setViewerScaleMode('fit-page', 1.0));

    if (vp) {
      vp.addEventListener('scroll', () => {
        if (scrollRafId || !currentPdfDoc) return;
        scrollRafId = global.requestAnimationFrame(() => {
          scrollRafId = 0;
          updateVisiblePageFromScroll();
        });
      }, { passive: true });

      if (typeof global.ResizeObserver === 'function') {
        viewportResizeObserver = new global.ResizeObserver(() => {
          if (!currentPdfDoc || !viewerModal || viewerModal.classList.contains('hidden')) return;
          const nextW = vp.clientWidth;
          const nextH = vp.clientHeight;
          if (nextW < 100 || nextH < 100) return;

          const widthChanged = Math.abs(nextW - lastObservedWidth) >= 2;
          const heightChanged = Math.abs(nextH - lastObservedHeight) >= 4;
          // In Fit-Width mode, ignore height-only mobile browser URL-bar shifts to prevent scroll jitter
          if (!widthChanged && !(scaleMode === 'fit-page' && heightChanged)) return;

          clearTimeout(resizeDebounceTimer);
          resizeDebounceTimer = setTimeout(() => {
            if (!currentPdfDoc || viewerModal.classList.contains('hidden')) return;
            relayoutAllPagesPreservingScroll();
          }, 110);
        });
        viewportResizeObserver.observe(vp);
      }
    }

    // Keyboard shortcuts
    document.addEventListener('keydown', (e) => {
      const activeEl = document.activeElement;
      const tag = activeEl && activeEl.tagName ? activeEl.tagName.toLowerCase() : '';
      const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(activeEl && activeEl.isContentEditable);
      const viewerOpen = Boolean(viewerModal && !viewerModal.classList.contains('hidden'));
      const searchInput = document.getElementById('searchInput');

      if (e.key === '/' && !isTyping && !viewerOpen) {
        e.preventDefault();
        if (searchInput) searchInput.focus();
        return;
      }

      if (!viewerOpen) return;

      if (e.key === 'Escape') {
        e.preventDefault();
        closeSecureViewer();
        return;
      }

      if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return;

      if (e.key === '+' || e.key === '=') {
        e.preventDefault();
        stepViewerZoom(1);
      } else if (e.key === '-' || e.key === '_') {
        e.preventDefault();
        stepViewerZoom(-1);
      } else if (e.key === '0') {
        e.preventDefault();
        setViewerScaleMode('fit-width', 1.0);
      } else if (vp && activeEl !== vp && ['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp'].includes(e.key)) {
        // Ensure scroll keys scroll the PDF reading desk smoothly even if focus was on a toolbar button
        e.preventDefault();
        const lineStep = 72;
        const pageStep = Math.max(180, Math.round(vp.clientHeight * 0.86));
        const delta = e.key === 'ArrowDown'
          ? lineStep
          : (e.key === 'ArrowUp' ? -lineStep : (e.key === 'PageDown' ? pageStep : -pageStep));
        vp.scrollBy({ top: delta, behavior: 'smooth' });
        try { vp.focus({ preventScroll: true }); } catch (_) {}
      }
    });
  }

  if (typeof document !== 'undefined') {
    document.addEventListener('DOMContentLoaded', async () => {
      const c = core();
      if (!c) return;
      c.initPage('vault');
      if (global.PodhaChat) global.PodhaChat.init();
      ensurePdfJsConfigured();

      // Parse initial query params (?q=, ?subject=, ?folder=, ?preset=, ?collection=, ?file=)
      const params = new URLSearchParams(global.location.search);
      const preset = (params.get('preset') || '').toLowerCase();
      if (preset === 'prelims') activeSubjectFilter = 'Top Schools Prelims';
      else if (params.get('subject')) activeSubjectFilter = params.get('subject');
      if (params.get('folder')) activeChapterFilter = params.get('folder');
      if (params.get('q')) activeSearchQuery = params.get('q');
      const colParam = (params.get('collection') || '').toLowerCase();
      if (['all', 'bookmarks', 'recent'].includes(colParam)) activeCollectionMode = colParam;
      const freshParam = (params.get('fresh') || '').toLowerCase();
      if (freshParam === '1' || freshParam === 'true' || preset === '2026-27') activeFreshOnly = true;
      const autoOpenFileId = params.get('file') || '';

      const searchInput = document.getElementById('searchInput');
      const clearBtn = document.getElementById('clearSearchBtn');
      if (searchInput && activeSearchQuery) {
        searchInput.value = activeSearchQuery;
        if (clearBtn) clearBtn.classList.remove('hidden');
      }

      if (searchInput) {
        searchInput.addEventListener('input', () => {
          activeSearchQuery = searchInput.value;
          currentPage = 1;
          if (clearBtn) clearBtn.classList.toggle('hidden', !activeSearchQuery.trim());
          applyFiltersAndRender();
          syncUrlParams();
        });
      }
      if (clearBtn) {
        clearBtn.addEventListener('click', () => {
          activeSearchQuery = '';
          currentPage = 1;
          if (searchInput) { searchInput.value = ''; searchInput.focus(); }
          clearBtn.classList.add('hidden');
          applyFiltersAndRender();
          syncUrlParams();
        });
      }

      const chapterSel = document.getElementById('chapterFilterSelect');
      if (chapterSel) {
        chapterSel.addEventListener('change', () => {
          activeChapterFilter = chapterSel.value || 'all';
          currentPage = 1;
          applyFiltersAndRender();
          syncUrlParams();
        });
      }

      document.querySelectorAll('.collection-tab').forEach(btn => {
        btn.addEventListener('click', () => {
          activeCollectionMode = btn.getAttribute('data-collection') || 'all';
          currentPage = 1;
          applyCollectionTabStyles();
          applyFiltersAndRender();
          syncUrlParams();
        });
      });

      const freshFilterBtn = document.getElementById('fresh2027FilterBtn');
      if (freshFilterBtn) {
        freshFilterBtn.addEventListener('click', () => {
          activeFreshOnly = !activeFreshOnly;
          currentPage = 1;
          applyFreshToggleStyles();
          populateChapterDropdown();
          applyFiltersAndRender();
          syncUrlParams();
        });
      }

      document.querySelectorAll('.subject-chip').forEach(btn => {
        btn.addEventListener('click', () => {
          activeSubjectFilter = btn.getAttribute('data-filter') || 'all';
          activeChapterFilter = 'all';
          currentPage = 1;
          applySubjectChipStyles();
          populateChapterDropdown();
          applyFiltersAndRender();
          syncUrlParams();
        });
      });

      const resetBtn = document.getElementById('resetFiltersBtn');
      if (resetBtn) resetBtn.addEventListener('click', resetAllFilters);

      const viewToggleBtn = document.getElementById('viewToggleBtn');
      if (viewToggleBtn) {
        viewToggleBtn.addEventListener('click', () => {
          viewMode = viewMode === 'list' ? 'grid' : 'list';
          const lbl = document.getElementById('viewModeLabel');
          if (lbl) lbl.textContent = viewMode === 'list' ? 'Grid View' : 'List View';
          applyFiltersAndRender();
        });
      }

      const refreshBtn = document.getElementById('refreshCatalogBtn');
      if (refreshBtn) {
        refreshBtn.addEventListener('click', async () => {
          const spin = document.getElementById('syncSpinIcon');
          if (spin) spin.classList.add('animate-spin');
          allFiles = await c.loadCatalog(true);
          if (spin) spin.classList.remove('animate-spin');
          updateCounters();
          populateChapterDropdown();
          applyFiltersAndRender();
          c.showToast(`Synced ${allFiles.length.toLocaleString()} study files`, 'emerald');
        });
      }

      const prevPageBtn = document.getElementById('prevPageBtn');
      const nextPageBtn = document.getElementById('nextPageBtn');
      if (prevPageBtn) {
        prevPageBtn.addEventListener('click', () => {
          if (currentPage > 1) {
            currentPage--;
            applyFiltersAndRender();
            global.scrollTo({ top: 0, behavior: 'smooth' });
          }
        });
      }
      if (nextPageBtn) {
        nextPageBtn.addEventListener('click', () => {
          currentPage++;
          applyFiltersAndRender();
          global.scrollTo({ top: 0, behavior: 'smooth' });
        });
      }

      attachViewerObserversAndControls();

      c.onDataChange(() => {
        updateCounters();
        updateViewerBookmarkButton();
        applyFiltersAndRender();
      });

      // Initial catalog load
      allFiles = await c.loadCatalog();
      const loadingEl = document.getElementById('catalogLoadingState');
      if (loadingEl) loadingEl.classList.add('hidden');
      updateCounters();
      applyCollectionTabStyles();
      applyFreshToggleStyles();
      applySubjectChipStyles();
      populateChapterDropdown();
      applyFiltersAndRender();

      // Auto-open PDF if ?file=<fileId> was passed from Home / Dashboard
      if (autoOpenFileId) {
        const match = allFiles.find(f => f.fileId === autoOpenFileId);
        const fallbackRec = c.state.recents.find(r => r.fileId === autoOpenFileId);
        openSecureViewer(
          autoOpenFileId,
          (match && match.name) || (fallbackRec && fallbackRec.name) || 'Study Document',
          (match && match.folder) || (fallbackRec && fallbackRec.folder) || 'General',
          (match && match.subject) || (fallbackRec && fallbackRec.subject) || 'General'
        );
      }
    });
  }

  const PodhaVaultViewer = {
    PDF_RANGE_CHUNK_SIZE,
    FRESH_WINDOW_DAYS,
    ZOOM_STEPS,
    MIN_ZOOM_FACTOR,
    MAX_ZOOM_FACTOR,
    MAX_READABLE_PORTRAIT_WIDTH,
    MAX_READABLE_LANDSCAPE_WIDTH,
    clampZoomMultiplier,
    computePdfPageLayout,
    sanitizeDownloadFilename,
    formatViewerSubtitle,
    formatViewerErrorMessage,
    isRecentAddedAt,
    getFreshBadgeLabel,
    isFresh2026Item,
    createFreshMicroBadge
  };

  global.PodhaVaultViewer = PodhaVaultViewer;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = PodhaVaultViewer;
  }
})(typeof window !== 'undefined' ? window : globalThis);
