/**
 * PoDha ICSE — Dedicated PDF Vault & Secure Canvas Viewer Controller (js/vault.js)
 * Reads & syncs ?q=, ?subject=, ?folder=, ?preset=, and ?file= query params via history.replaceState.
 */
(function () {
  'use strict';

  const ITEMS_PER_PAGE = 36;
  let allFiles = [];
  let activeSearchQuery = '';
  let activeSubjectFilter = 'all';
  let activeChapterFilter = 'all';
  let activeCollectionMode = 'all';
  let currentPage = 1;
  let viewMode = 'list';

  // PDF Viewer state
  let currentPdfDoc = null;
  let currentPdfPage = 1;
  let totalPdfPages = 1;
  let currentScale = 1.25;
  let currentViewingFileId = null;
  let currentViewingFile = null;

  function core() {
    return window.PodhaCore;
  }

  function syncUrlParams() {
    try {
      const url = new URL(window.location.href);
      const setOrDel = (k, v) => {
        if (v && v !== 'all') url.searchParams.set(k, v);
        else url.searchParams.delete(k);
      };
      setOrDel('q', activeSearchQuery.trim());
      setOrDel('subject', activeSubjectFilter);
      setOrDel('folder', activeChapterFilter);
      setOrDel('collection', activeCollectionMode);
      url.searchParams.delete('preset');
      if (currentViewingFileId) url.searchParams.set('file', currentViewingFileId);
      else url.searchParams.delete('file');
      const next = url.pathname + (url.search ? url.search : '');
      window.history.replaceState({}, document.title, next);
    } catch (_) {}
  }

  function filterFiles(query, files) {
    const clean = String(query || '').trim().toLowerCase();
    if (!clean) return files;
    const words = clean.split(/\s+/).filter(Boolean);
    return files.filter(file => {
      const hay = `${file.name} ${file.folder} ${file.subject}`.toLowerCase();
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
  }

  function populateChapterDropdown() {
    const select = document.getElementById('chapterFilterSelect');
    if (!select) return;

    const scoped = activeSubjectFilter === 'all'
      ? allFiles
      : allFiles.filter(f => f.subject === activeSubjectFilter);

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
      h.textContent = activeCollectionMode === 'bookmarks'
        ? 'No saved PDFs yet'
        : (activeCollectionMode === 'recent' ? 'No recently viewed PDFs' : 'No matching study materials');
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
              <span class="inline-flex items-center gap-1.5 text-[11px] font-semibold text-[#a1a7a5] bg-white/[0.05] px-2.5 py-0.5 rounded-full border border-white/10">
                <span class="subj-dot" data-subj="${safeSubj}"></span>
                <span>${safeSubj}</span>
              </span>
              <button type="button" data-bookmark-btn="true" class="lg-spring p-1.5 rounded-lg border ${saved ? 'bg-[#14b8a6]/15 border-[#14b8a6]/40 text-[#2dd4bf]' : 'bg-[#101314] border-white/15 text-[#6d7572] hover:text-[#f4f5f4]'}" title="${saved ? 'Remove bookmark' : 'Save PDF'}" aria-label="${saved ? 'Remove bookmark' : 'Save PDF'}">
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
              <div class="flex items-center gap-2 flex-wrap">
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
        subject: r.subject
      });
    }

    if (activeSubjectFilter !== 'all') {
      candidates = candidates.filter(f => f.subject === activeSubjectFilter);
    }
    if (activeChapterFilter !== 'all') {
      candidates = candidates.filter(f => (f.folder || 'General') === activeChapterFilter);
    }

    const filtered = filterFiles(activeSearchQuery, candidates);

    const resetBtn = document.getElementById('resetFiltersBtn');
    const hasFilters = Boolean(activeSearchQuery.trim() || activeSubjectFilter !== 'all' || activeChapterFilter !== 'all' || activeCollectionMode !== 'all');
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
    currentPage = 1;
    const input = document.getElementById('searchInput');
    if (input) input.value = '';
    const clearBtn = document.getElementById('clearSearchBtn');
    if (clearBtn) clearBtn.classList.add('hidden');
    applyCollectionTabStyles();
    applySubjectChipStyles();
    populateChapterDropdown();
    applyFiltersAndRender();
    syncUrlParams();
  }

  // --------------------------------------------------------------------------
  // SECURE CANVAS PDF VIEWER
  // --------------------------------------------------------------------------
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

  async function renderPdfPage(pageNum) {
    if (!currentPdfDoc) return;
    currentPdfPage = pageNum;
    const canvas = document.getElementById('pdfCanvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const page = await currentPdfDoc.getPage(pageNum);
    const viewport = page.getViewport({ scale: currentScale });
    canvas.height = viewport.height;
    canvas.width = viewport.width;
    await page.render({ canvasContext: ctx, viewport }).promise;

    const inp = document.getElementById('currentPageInput');
    const tot = document.getElementById('totalPagesSpan');
    const prev = document.getElementById('viewerPrevPageBtn');
    const next = document.getElementById('viewerNextPageBtn');
    const zoom = document.getElementById('zoomLevelDisplay');
    if (inp) { inp.value = String(pageNum); inp.max = String(totalPdfPages); }
    if (tot) tot.textContent = String(totalPdfPages);
    if (prev) prev.disabled = pageNum <= 1;
    if (next) next.disabled = pageNum >= totalPdfPages;
    if (zoom) zoom.textContent = `${Math.round(currentScale * 100)}%`;
  }

  function showFallbackViewer(fileId, title, folder, error, telegramLink) {
    const overlay = document.getElementById('viewerLoadingOverlay');
    const canvasWrapper = document.getElementById('canvasWrapper');
    const fallback = document.getElementById('viewerFallbackContainer');
    const large = document.getElementById('viewerLargeFileContainer');
    const toolbar = document.getElementById('viewerToolbar');
    if (overlay) overlay.classList.add('opacity-0', 'pointer-events-none');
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
    if (d) d.textContent = (error && error.message) || 'Unable to stream document right now.';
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

  function showLargeFileModal(fileId, title, folder, fileSizeBytes, linkUrl) {
    const overlay = document.getElementById('viewerLoadingOverlay');
    const canvasWrapper = document.getElementById('canvasWrapper');
    const fallback = document.getElementById('viewerFallbackContainer');
    const large = document.getElementById('viewerLargeFileContainer');
    const toolbar = document.getElementById('viewerToolbar');
    if (overlay) overlay.classList.add('opacity-0', 'pointer-events-none');
    if (canvasWrapper) canvasWrapper.classList.add('hidden');
    if (toolbar) toolbar.classList.add('opacity-40', 'pointer-events-none');
    if (fallback) fallback.classList.add('hidden');

    const t = document.getElementById('largeFileDocTitle');
    const f = document.getElementById('largeFileDocFolder');
    const s = document.getElementById('largeFileSizeDisplay');
    const idEl = document.getElementById('largeFileIdDisplay');
    const link = document.getElementById('largeFileTelegramLink');
    if (t) t.textContent = title || 'Large Document';
    if (f) f.textContent = folder || 'Study Materials';
    if (s) s.textContent = fileSizeBytes ? `${(fileSizeBytes / (1024 * 1024)).toFixed(1)} MB` : 'larger than 20 MB';
    if (idEl) idEl.textContent = `ID: ${fileId}`;
    if (link) {
      if (linkUrl && /^https?:\/\//i.test(linkUrl)) {
        link.href = linkUrl;
        link.classList.remove('hidden');
      } else {
        link.classList.add('hidden');
      }
    }
    if (large) large.classList.remove('hidden');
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
    if (!modal) return;

    currentViewingFileId = fileId;
    currentViewingFile = { fileId, name: title || 'Document Preview', folder: folder || 'General', subject: subject || 'General' };
    c.recordRecentlyViewed(currentViewingFile);
    updateViewerBookmarkButton();
    syncUrlParams();

    if (titleEl) titleEl.textContent = currentViewingFile.name;
    if (idBadge) idBadge.textContent = `ID: ${fileId}`;

    modal.classList.remove('hidden');
    document.body.classList.add('overflow-hidden', 'pdf-viewer-open');
    if (overlay) overlay.classList.remove('opacity-0', 'pointer-events-none');
    if (fallback) fallback.classList.add('hidden');
    if (large) large.classList.add('hidden');
    if (canvasWrapper) canvasWrapper.classList.remove('hidden');
    if (toolbar) toolbar.classList.remove('opacity-40', 'pointer-events-none');
    if (statusMsg) statusMsg.textContent = 'Connecting to document stream...';
    if (subStatus) subStatus.textContent = `Resolving [${String(fileId).slice(0, 16)}...]`;

    let resolvedTg = c.state.publicConfig.telegramChannelLink;

    try {
      let isLarge = false;
      let fileSizeBytes = null;

      if (c.API_BASE) {
        try {
          const resolveRes = await fetch(`${c.API_BASE}/api/resolve/${encodeURIComponent(fileId)}`, { credentials: c.FETCH_CREDENTIALS });
          const data = await resolveRes.json().catch(() => ({}));
          if (resolveRes.status === 429) {
            showFallbackViewer(fileId, title, folder, new Error((data && data.message) || 'Too many requests. Wait a moment.'), resolvedTg);
            return;
          }
          if (data && data.telegramLink) resolvedTg = data.telegramLink;
          if (data && data.isLargeFile && data.streamUrl) {
            showLargeFileModal(fileId, title, folder, data.fileSize || null, data.streamUrl);
            return;
          }
          if (resolveRes.status === 413 || (data && data.error === 'FILE_TOO_LARGE')) {
            isLarge = true;
            fileSizeBytes = (data && data.fileSize) || null;
          }
        } catch (_) {}
      }

      if (isLarge) {
        showLargeFileModal(fileId, title, folder, fileSizeBytes, resolvedTg);
        return;
      }

      const streamUrl = `${c.API_BASE}/api/stream/${encodeURIComponent(fileId)}`;
      if (statusMsg) statusMsg.textContent = 'Streaming document pages...';
      if (subStatus) subStatus.textContent = 'Rendering PDF onto canvas';

      if (!window.pdfjsLib) throw new Error('PDF viewer engine unavailable.');

      const loadingTask = window.pdfjsLib.getDocument({
        url: streamUrl,
        withCredentials: true,
        cMapUrl: 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/cmaps/',
        cMapPacked: true
      });
      currentPdfDoc = await loadingTask.promise;
      totalPdfPages = currentPdfDoc.numPages;
      currentPdfPage = 1;
      await renderPdfPage(1);
      if (overlay) overlay.classList.add('opacity-0', 'pointer-events-none');
    } catch (err) {
      const msg = String((err && err.message) || '').toLowerCase();
      if (msg.includes('file is too big') || msg.includes('file_too_large') || msg.includes('exceeds 20mb')) {
        showLargeFileModal(fileId, title, folder, null, resolvedTg);
      } else {
        showFallbackViewer(fileId, title, folder, err, resolvedTg);
      }
    }
  }

  function closeSecureViewer() {
    const modal = document.getElementById('secureViewerModal');
    if (modal) modal.classList.add('hidden');
    document.body.classList.remove('overflow-hidden', 'pdf-viewer-open');
    currentPdfDoc = null;
    currentViewingFileId = null;
    currentViewingFile = null;
    syncUrlParams();
  }

  document.addEventListener('DOMContentLoaded', async () => {
    const c = core();
    c.initPage('vault');
    if (window.PodhaChat) window.PodhaChat.init();

    // Parse initial query params (?q=, ?subject=, ?folder=, ?preset=, ?collection=, ?file=)
    const params = new URLSearchParams(window.location.search);
    const preset = (params.get('preset') || '').toLowerCase();
    if (preset === 'prelims') activeSubjectFilter = 'Top Schools Prelims';
    else if (params.get('subject')) activeSubjectFilter = params.get('subject');
    if (params.get('folder')) activeChapterFilter = params.get('folder');
    if (params.get('q')) activeSearchQuery = params.get('q');
    const colParam = (params.get('collection') || '').toLowerCase();
    if (['all', 'bookmarks', 'recent'].includes(colParam)) activeCollectionMode = colParam;
    const autoOpenFileId = params.get('file') || '';

    const searchInput = document.getElementById('searchInput');
    const clearBtn = document.getElementById('clearSearchBtn');
    if (searchInput && activeSearchQuery) {
      searchInput.value = activeSearchQuery;
      if (clearBtn) clearBtn.classList.remove('hidden');
    }

    // Wire search & filter controls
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
    if (prevPageBtn) prevPageBtn.addEventListener('click', () => { if (currentPage > 1) { currentPage--; applyFiltersAndRender(); window.scrollTo({ top: 0, behavior: 'smooth' }); } });
    if (nextPageBtn) nextPageBtn.addEventListener('click', () => { currentPage++; applyFiltersAndRender(); window.scrollTo({ top: 0, behavior: 'smooth' }); });

    // Wire PDF Viewer controls
    const closeViewerBtns = document.querySelectorAll('[data-close-viewer]');
    closeViewerBtns.forEach(b => b.addEventListener('click', closeSecureViewer));
    const viewerModal = document.getElementById('secureViewerModal');
    if (viewerModal) viewerModal.addEventListener('click', (e) => { if (e.target === viewerModal) closeSecureViewer(); });
    const vBm = document.getElementById('viewerBookmarkBtn');
    if (vBm) vBm.addEventListener('click', () => { if (currentViewingFileId) c.toggleBookmark(currentViewingFileId, currentViewingFile && currentViewingFile.name); });
    const vPrev = document.getElementById('viewerPrevPageBtn');
    if (vPrev) vPrev.addEventListener('click', () => { if (currentPdfPage > 1) renderPdfPage(currentPdfPage - 1); });
    const vNext = document.getElementById('viewerNextPageBtn');
    if (vNext) vNext.addEventListener('click', () => { if (currentPdfPage < totalPdfPages) renderPdfPage(currentPdfPage + 1); });
    const vPageInp = document.getElementById('currentPageInput');
    if (vPageInp) vPageInp.addEventListener('change', () => {
      const n = parseInt(vPageInp.value, 10);
      if (!isNaN(n) && n >= 1 && n <= totalPdfPages) renderPdfPage(n);
      else vPageInp.value = String(currentPdfPage);
    });
    const vZoomOut = document.getElementById('viewerZoomOutBtn');
    if (vZoomOut) vZoomOut.addEventListener('click', () => { currentScale = Math.max(0.5, currentScale - 0.2); renderPdfPage(currentPdfPage); });
    const vZoomIn = document.getElementById('viewerZoomInBtn');
    if (vZoomIn) vZoomIn.addEventListener('click', () => { currentScale = Math.min(3.0, currentScale + 0.2); renderPdfPage(currentPdfPage); });
    const vFit = document.getElementById('viewerFitWidthBtn');
    if (vFit) vFit.addEventListener('click', () => {
      const vp = document.getElementById('viewerBodyViewport');
      if (!vp || !currentPdfDoc) return;
      currentPdfDoc.getPage(currentPdfPage).then(page => {
        currentScale = Math.min(vp.clientWidth - 40, 960) / page.getViewport({ scale: 1.0 }).width;
        renderPdfPage(currentPdfPage);
      });
    });
    const vp = document.getElementById('viewerBodyViewport');
    if (vp) vp.addEventListener('contextmenu', (e) => e.preventDefault());

    // Keyboard shortcuts
    document.addEventListener('keydown', (e) => {
      const tag = document.activeElement ? document.activeElement.tagName.toLowerCase() : '';
      const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select';
      const viewerOpen = Boolean(viewerModal && !viewerModal.classList.contains('hidden'));
      if (e.key === '/' && !isTyping && !viewerOpen) {
        e.preventDefault();
        if (searchInput) searchInput.focus();
      } else if (e.key === 'Escape' && viewerOpen) {
        e.preventDefault();
        closeSecureViewer();
      } else if (viewerOpen && !isTyping && e.key === 'ArrowLeft' && currentPdfPage > 1) {
        e.preventDefault();
        renderPdfPage(currentPdfPage - 1);
      } else if (viewerOpen && !isTyping && e.key === 'ArrowRight' && currentPdfPage < totalPdfPages) {
        e.preventDefault();
        renderPdfPage(currentPdfPage + 1);
      } else if (viewerOpen && (e.ctrlKey || e.metaKey) && ['p', 'P', 's', 'S'].includes(e.key)) {
        e.preventDefault();
      }
    });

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
})();
