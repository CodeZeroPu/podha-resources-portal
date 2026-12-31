/**
 * PoDha ICSE — Hero-First Homepage & Subterranean Directory Controller (js/home.js)
 * Harmonized with the World Tree White-Ink Archival Canvas & Obsidian Ink design system.
 */
(function () {
  'use strict';

  let currentFeaturedItems = [];
  let shuffleCounter = 0;

  function core() {
    return window.PodhaCore;
  }

  function renderQuickLiveStats() {
    const c = core();
    const prepEl = document.getElementById('homeQuickPrepPct');
    const goalsEl = document.getElementById('homeQuickGoalsPct');
    const best5El = document.getElementById('homeQuickBest5Pct');

    const pred = c.computeCisceBestOf5Prediction(c.state.syllabus, c.state.prepProgress, c.state.prepSettings);
    if (prepEl) {
      prepEl.textContent = `${pred.overallSyllabusPercent}%`;
    }
    if (best5El) {
      best5El.textContent = `${pred.predictedPercentage.toFixed(1)}% Best-of-5`;
    }
    if (goalsEl) {
      const todayGoals = c.state.dailyGoalsByDate[c.getDateOffsetKey(0)] || [];
      const stats = c.computeDailyGoalStats(todayGoals);
      goalsEl.textContent = stats.total > 0 ? `${stats.completed}/${stats.total} · ${stats.percent}%` : '0%';
    }
  }

  function renderCatalogDirectory(files) {
    const c = core();
    const countsLine = document.getElementById('homeCatalogCountsLine');
    const heroSubtitle = document.getElementById('homeHeroDynamicSubtitle');
    const prelimsEl = document.getElementById('homeQuickPrelimsCount');
    const totalEl = document.getElementById('homeQuickTotalCount');
    const grid = document.getElementById('homeSubjectDirectoryGrid');

    const folders = new Set(files.map(f => f.folder));
    const subjects = new Set(files.map(f => f.subject));
    const countMap = {};
    files.forEach(f => {
      countMap[f.subject] = (countMap[f.subject] || 0) + 1;
    });

    if (files.length > 0) {
      if (heroSubtitle) {
        heroSubtitle.textContent = `${files.length.toLocaleString()} notes, prelim papers, and chapter tools across ${folders.size.toLocaleString()} folders. Free archival library, no login required.`;
      }
      if (countsLine) {
        countsLine.textContent = `${files.length.toLocaleString()} PDFs · ${folders.size.toLocaleString()} folders · ${subjects.size.toLocaleString()} subjects`;
      }
    }
    if (prelimsEl) prelimsEl.textContent = (countMap['Top Schools Prelims'] || 0).toLocaleString();
    if (totalEl) totalEl.textContent = files.length.toLocaleString();

    if (!grid) return;
    grid.innerHTML = '';

    c.SUBJECT_DIRECTORY.forEach(item => {
      const count = countMap[item.key] || 0;
      const pill = document.createElement('a');
      pill.href = `/vault?subject=${encodeURIComponent(item.key)}`;
      pill.className = 'obs-chip lg-spring inline-flex items-center gap-2.5 px-4 min-h-[42px] rounded-full text-xs sm:text-[13px] font-medium';

      const dot = document.createElement('span');
      dot.className = 'subj-dot';
      dot.setAttribute('data-subj', item.key);

      const nameEl = document.createElement('span');
      nameEl.className = 'text-[#f4f5f4] font-medium';
      nameEl.textContent = item.label;

      const countEl = document.createElement('span');
      countEl.className = 'text-[11px] font-mono tabular-nums text-[#6d7572]';
      countEl.textContent = count.toLocaleString();

      pill.appendChild(dot);
      pill.appendChild(nameEl);
      pill.appendChild(countEl);
      grid.appendChild(pill);
    });
  }

  function renderRecentlyViewed() {
    const c = core();
    const section = document.getElementById('recentSection');
    const container = document.getElementById('recentShelfContainer');
    if (!section || !container) return;

    const recents = c.state.recents || [];
    if (recents.length === 0) {
      section.classList.add('hidden');
      container.innerHTML = '';
      return;
    }

    section.classList.remove('hidden');
    container.innerHTML = '';

    recents.slice(0, 8).forEach(item => {
      const card = document.createElement('a');
      card.href = `/vault?file=${encodeURIComponent(item.fileId)}`;
      card.className = 'lg-surface-content lg-spring rounded-2xl p-3.5 min-w-[225px] max-w-[245px] shrink-0 flex flex-col justify-between gap-2';

      const top = document.createElement('div');
      top.className = 'flex items-center justify-between gap-2';

      const subjWrap = document.createElement('span');
      subjWrap.className = 'inline-flex items-center gap-1.5 min-w-0';
      const dot = document.createElement('span');
      dot.className = 'subj-dot';
      dot.setAttribute('data-subj', item.subject || 'General');
      const subj = document.createElement('span');
      subj.className = 'text-[10px] font-semibold text-[#a1a7a5] truncate';
      subj.textContent = item.subject || 'General';
      subjWrap.appendChild(dot);
      subjWrap.appendChild(subj);

      const time = document.createElement('span');
      time.className = 'text-[10px] font-mono tabular-nums text-[#6d7572] shrink-0';
      time.textContent = c.formatRelativeTime(item.viewedAt);

      top.appendChild(subjWrap);
      top.appendChild(time);

      const title = document.createElement('div');
      title.className = 'text-xs font-semibold text-[#f4f5f4] line-clamp-2 leading-snug';
      title.textContent = item.name || 'Study Document';

      const folder = document.createElement('div');
      folder.className = 'text-[10px] text-[#6d7572] truncate pt-1.5 border-t border-white/[0.07]';
      folder.textContent = item.folder || 'General';

      card.appendChild(top);
      card.appendChild(title);
      card.appendChild(folder);
      container.appendChild(card);
    });
  }

  function renderFeaturedCards(items, badgeText) {
    const c = core();
    const loadingEl = document.getElementById('featuredLoadingState');
    const gridEl = document.getElementById('featuredGrid');
    const badgeEl = document.getElementById('featuredDateBadge');

    if (loadingEl) loadingEl.classList.add('hidden');
    if (gridEl) gridEl.classList.remove('hidden');
    if (badgeEl && badgeText) badgeEl.textContent = badgeText;
    if (!gridEl) return;

    gridEl.innerHTML = '';
    if (!Array.isArray(items) || items.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'col-span-full p-6 text-center text-xs text-[#6d7572] lg-surface-content rounded-2xl';
      empty.textContent = 'Today’s picks will appear once the catalog finishes loading.';
      gridEl.appendChild(empty);
      return;
    }

    items.forEach(file => {
      const saved = c.isBookmarked(file.fileId);
      const card = document.createElement('article');
      card.className = 'lg-surface-card lg-specular rounded-2xl p-4 flex flex-col justify-between gap-4';

      const top = document.createElement('div');
      top.className = 'space-y-2';

      const metaRow = document.createElement('div');
      metaRow.className = 'flex items-center justify-between gap-2';

      const subjWrap = document.createElement('div');
      subjWrap.className = 'inline-flex items-center gap-1.5 min-w-0';
      const dot = document.createElement('span');
      dot.className = 'subj-dot';
      dot.setAttribute('data-subj', file.subject || 'General');
      const subj = document.createElement('span');
      subj.className = 'text-[11px] font-semibold text-[#a1a7a5] truncate';
      subj.textContent = file.subject || 'ICSE';
      subjWrap.appendChild(dot);
      subjWrap.appendChild(subj);

      const bmBtn = document.createElement('button');
      bmBtn.type = 'button';
      bmBtn.className = saved
        ? 'lg-spring w-8 h-8 flex items-center justify-center rounded-lg border bg-[#14b8a6]/15 border-[#14b8a6]/40 text-[#2dd4bf] shrink-0'
        : 'lg-spring w-8 h-8 flex items-center justify-center rounded-lg border bg-[#101314] border-white/15 text-[#6d7572] hover:text-[#f4f5f4] shrink-0';
      bmBtn.title = saved ? 'Remove bookmark' : 'Save PDF';
      bmBtn.setAttribute('aria-label', bmBtn.title);
      bmBtn.innerHTML = `<svg class="w-3.5 h-3.5" fill="${saved ? 'currentColor' : 'none'}" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M5 5a2 2 0 012-2h10a2 2 0 012 2v16l-7-3.5L5 21V5z"/></svg>`;
      bmBtn.addEventListener('click', () => {
        c.toggleBookmark(file.fileId, file.name);
      });

      metaRow.appendChild(subjWrap);
      metaRow.appendChild(bmBtn);

      const titleLink = document.createElement('a');
      titleLink.href = `/vault?file=${encodeURIComponent(file.fileId)}`;
      titleLink.className = 'block text-sm font-semibold text-[#f4f5f4] hover:text-white leading-snug line-clamp-2';
      titleLink.textContent = file.name || 'Study Document';

      const folderEl = document.createElement('p');
      folderEl.className = 'text-[11px] text-[#6d7572] truncate';
      folderEl.textContent = file.folder || 'General';

      top.appendChild(metaRow);
      top.appendChild(titleLink);
      top.appendChild(folderEl);

      const actions = document.createElement('div');
      actions.className = 'pt-3 border-t border-white/[0.08] flex items-center justify-between gap-2';

      const readLink = document.createElement('a');
      readLink.href = `/vault?file=${encodeURIComponent(file.fileId)}`;
      readLink.className = 'lg-spring flex-1 inline-flex items-center justify-center min-h-[36px] px-3 rounded-xl btn-ink-secondary text-xs font-semibold';
      readLink.textContent = 'Read';

      const openLink = document.createElement('a');
      if (file.isLargeFile && file.fallbackUrl) {
        openLink.href = file.fallbackUrl;
        openLink.target = '_blank';
        openLink.rel = 'noopener noreferrer';
        openLink.textContent = 'Open';
      } else {
        openLink.href = `/vault?file=${encodeURIComponent(file.fileId)}`;
        openLink.textContent = 'Open PDF';
      }
      openLink.className = 'lg-spring flex-1 inline-flex items-center justify-center min-h-[36px] px-3 rounded-xl btn-ink-primary text-xs font-semibold';

      actions.appendChild(readLink);
      actions.appendChild(openLink);

      card.appendChild(top);
      card.appendChild(actions);
      gridEl.appendChild(card);
    });
  }

  document.addEventListener('DOMContentLoaded', async () => {
    const c = core();
    c.initPage('home');
    if (window.PodhaChat) window.PodhaChat.init();

    renderQuickLiveStats();
    renderRecentlyViewed();

    const shuffleBtn = document.getElementById('shuffleFeaturedBtn');
    if (shuffleBtn) {
      shuffleBtn.addEventListener('click', () => {
        const files = c.state.catalogFiles || [];
        if (!files.length) return;
        shuffleCounter += 1;
        currentFeaturedItems = c.pickFeaturedResources(files, 6, `podha-shuffle-${Date.now()}-${shuffleCounter}`);
        renderFeaturedCards(currentFeaturedItems, 'Shuffled Picks');
        c.showToast('Shuffled 6 archival study picks');
      });
    }

    c.onDataChange(() => {
      renderQuickLiveStats();
      renderRecentlyViewed();
      if (currentFeaturedItems.length > 0) {
        const badgeEl = document.getElementById('featuredDateBadge');
        renderFeaturedCards(currentFeaturedItems, badgeEl ? badgeEl.textContent : 'Daily Picks');
      }
    });

    const [, files] = await Promise.all([c.loadSyllabus(), c.loadCatalog()]);
    renderQuickLiveStats();
    renderCatalogDirectory(files);

    const niceDate = new Date().toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
    currentFeaturedItems = c.pickFeaturedResources(files, 6, `podha-featured-${c.getDateOffsetKey(0)}`);
    renderFeaturedCards(currentFeaturedItems, `Daily Picks · ${niceDate}`);
  });
})();
