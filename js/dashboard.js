/**
 * PoDha ICSE — Dedicated Student Dashboard Controller (js/dashboard.js)
 * Tabs (URL hash synced): #overview, #library, #profile, #settings
 * 100% XSS-safe (createElement + textContent ONLY) and zero native alert()/confirm().
 */
(function (global) {
  'use strict';

  const VALID_TABS = ['overview', 'library', 'profile', 'settings'];
  let activeTab = 'overview';
  let confirmClearRecentsArmed = false;
  let confirmResetAllArmed = false;

  function core() {
    return global.PodhaCore;
  }

  function getTabFromHash() {
    const hash = (window.location.hash || '').replace(/^#/, '').toLowerCase();
    return VALID_TABS.includes(hash) ? hash : 'overview';
  }

  function switchTab(tab, updateHash = true) {
    activeTab = VALID_TABS.includes(tab) ? tab : 'overview';

    VALID_TABS.forEach(t => {
      const panel = document.getElementById(`dashSection_${t}`);
      if (panel) panel.classList.toggle('hidden', t !== activeTab);
    });

    document.querySelectorAll('[data-dash-tab]').forEach(btn => {
      const active = btn.getAttribute('data-dash-tab') === activeTab;
      btn.classList.toggle('lg-pill-active', active);
      btn.classList.toggle('font-semibold', active);
      btn.classList.toggle('text-[#a1a7a5]', !active);
    });

    if (updateHash) {
      try {
        window.history.replaceState({}, document.title, `#${activeTab}`);
      } catch (_) {}
    }
  }

  // --------------------------------------------------------------------------
  // TAB 1: OVERVIEW & PERFORMANCE
  // --------------------------------------------------------------------------
  function renderOverview() {
    const c = core();
    const syl = c.state.syllabus;
    const settings = c.state.prepSettings;
    const pred = c.computeCisceBestOf5Prediction(syl, c.state.prepProgress, settings);
    const todayKey = c.getDateOffsetKey(0);
    const todayStats = c.computeDailyGoalStats(c.state.dailyGoalsByDate[todayKey] || []);
    const streak = c.computeDailyGoalStreak(c.state.dailyGoalsByDate, todayKey);

    const set = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
    set('ovBestOf5Pct', `${pred.predictedPercentage.toFixed(1)}%`);
    set('ovSyllabusPct', `${pred.overallSyllabusPercent}%`);
    set('ovStreakVal', `${streak}d · ${todayStats.percent}%`);
    set('ovWeakCount', String(pred.doubtfulAndRevisionCount));

    const dropped = pred.groups.find(g => g.dropped);
    const gap = Number((settings.targetPercent - pred.predictedPercentage).toFixed(1));
    const noteEl = document.getElementById('ovBestOf5Note');
    if (noteEl) {
      const gapText = gap <= 0
        ? `Above your ${settings.targetPercent}% target`
        : `${gap.toFixed(1)}% away from your ${settings.targetPercent}% target`;
      const dropText = dropped ? `English compulsory · ${dropped.label} dropped (lowest)` : 'English compulsory · Best of 5';
      noteEl.textContent = `${dropText} · ${gapText}`;
    }

    // Zero-state guidance banner if student hasn't started tracking yet
    const zeroBanner = document.getElementById('ovZeroStateBanner');
    const startedCount = pred.totalChapters - (pred.statusCounts.not_started || 0);
    if (zeroBanner) zeroBanner.classList.toggle('hidden', startedCount > 0 || todayStats.total > 0);

    // Subject-by-subject horizontal readiness bars (pure HTML/CSS, link to /prep?subject=...)
    const barsEl = document.getElementById('ovSubjectReadinessBars');
    if (barsEl && syl) {
      barsEl.innerHTML = '';
      syl.subjects.forEach(s => {
        const meta = pred.subjectScores[s.subjectId] || { name: s.name, completionPct: 0, predictedScore: settings.internalMarks };
        const row = document.createElement('a');
        row.href = `/prep?subject=${encodeURIComponent(s.subjectId)}`;
        row.className = 'block lg-surface-content density-row lg-spring rounded-xl px-3.5 py-2.5 space-y-1.5';

        const top = document.createElement('div');
        top.className = 'flex items-center justify-between gap-2 text-xs';
        const nameEl = document.createElement('span');
        nameEl.className = 'font-semibold text-[#f4f5f4] truncate';
        nameEl.textContent = meta.name;
        const valEl = document.createElement('span');
        valEl.className = 'font-mono tabular-nums font-medium text-[#a1a7a5] shrink-0';
        valEl.textContent = `${meta.completionPct}% syllabus · ${meta.predictedScore.toFixed(1)}% pred`;
        top.appendChild(nameEl);
        top.appendChild(valEl);

        const track = document.createElement('div');
        track.className = 'h-1.5 rounded-full bg-white/10 overflow-hidden';
        const fill = document.createElement('div');
        fill.className = meta.completionPct >= 75 ? 'h-full rounded-full bg-[#14b8a6]' : 'h-full rounded-full bg-[#f4f5f4]';
        fill.style.width = `${meta.completionPct}%`;
        track.appendChild(fill);

        row.appendChild(top);
        row.appendChild(track);
        barsEl.appendChild(row);
      });
    }

    // Chapter Status Breakdown
    const breakdownEl = document.getElementById('ovStatusBreakdown');
    if (breakdownEl) {
      breakdownEl.innerHTML = '';
      const defs = [
        { key: 'completed', label: 'Completed', color: 'bg-[#14b8a6]' },
        { key: 'in_progress', label: 'In Progress', color: 'bg-[#f4f5f4]' },
        { key: 'revision', label: 'Revision Needed', color: 'bg-amber-400' },
        { key: 'doubtful', label: 'Doubtful', color: 'bg-rose-400' },
        { key: 'not_started', label: 'Not Started', color: 'bg-white/20' }
      ];
      defs.forEach(d => {
        const count = pred.statusCounts[d.key] || 0;
        const pct = pred.totalChapters > 0 ? Math.round((count / pred.totalChapters) * 100) : 0;
        const item = document.createElement('div');
        item.className = 'flex items-center justify-between gap-3 text-xs';

        const left = document.createElement('div');
        left.className = 'flex items-center gap-2';
        const dot = document.createElement('span');
        dot.className = `w-2 h-2 rounded-full ${d.color} shrink-0`;
        const lbl = document.createElement('span');
        lbl.className = 'font-medium text-[#a1a7a5]';
        lbl.textContent = d.label;
        left.appendChild(dot);
        left.appendChild(lbl);

        const right = document.createElement('span');
        right.className = 'font-mono tabular-nums font-semibold text-[#f4f5f4]';
        right.textContent = `${count} (${pct}%)`;

        item.appendChild(left);
        item.appendChild(right);
        breakdownEl.appendChild(item);
      });
    }

    // Last 7 Days Daily Goals bar strip
    const weekEl = document.getElementById('ovWeekGoalsStrip');
    if (weekEl) {
      weekEl.innerHTML = '';
      for (let offset = -6; offset <= 0; offset++) {
        const dk = c.getDateOffsetKey(offset);
        const ds = c.computeDailyGoalStats(c.state.dailyGoalsByDate[dk] || []);
        const col = document.createElement('div');
        col.className = 'flex flex-col items-center gap-1 h-full justify-end';
        const wrap = document.createElement('div');
        wrap.className = 'w-full h-12 rounded-md bg-white/[0.07] flex items-end overflow-hidden';
        wrap.title = `${dk}: ${ds.percent}% (${ds.completed}/${ds.total})`;
        const fill = document.createElement('div');
        fill.className = offset === 0 ? 'w-full rounded-t-md bg-[#f4f5f4]' : (ds.percent === 100 && ds.total > 0 ? 'w-full rounded-t-md bg-[#14b8a6]' : 'w-full rounded-t-md bg-white/35');
        fill.style.height = `${ds.percent > 0 ? Math.max(12, ds.percent) : 0}%`;
        wrap.appendChild(fill);
        const dObj = new Date(dk + 'T12:00:00');
        const lbl = document.createElement('span');
        lbl.className = offset === 0 ? 'text-[10px] font-bold text-[#f4f5f4]' : 'text-[10px] text-[#6d7572]';
        lbl.textContent = dObj.toLocaleDateString('en-US', { weekday: 'narrow' });
        col.appendChild(wrap);
        col.appendChild(lbl);
        weekEl.appendChild(col);
      }
    }

    // Top 3 Focus Areas
    const focusEl = document.getElementById('ovFocusAreasList');
    if (focusEl) {
      focusEl.innerHTML = '';
      if (pred.boosters.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'col-span-full text-xs text-[#6d7572] py-2';
        empty.textContent = 'No Doubtful or Revision Needed chapters yet. Mark weak chapters in Prep Tracker to unlock targeted focus recommendations.';
        focusEl.appendChild(empty);
      } else {
        pred.boosters.forEach(b => {
          const card = document.createElement('div');
          card.className = 'lg-surface-content rounded-2xl p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3';

          const head = document.createElement('div');
          head.className = 'space-y-1 min-w-0';
          const tagRow = document.createElement('div');
          tagRow.className = 'flex items-center gap-2 flex-wrap';
          const sTag = document.createElement('span');
          sTag.className = 'text-[10px] font-semibold text-[#a1a7a5] bg-white/[0.06] border border-white/10 px-2 py-0.5 rounded-md';
          sTag.textContent = b.subjectName;
          const stTag = document.createElement('span');
          stTag.className = b.status === 'doubtful'
            ? 'text-[10px] font-semibold text-rose-300 bg-rose-500/15 px-2 py-0.5 rounded-md border border-rose-400/30'
            : 'text-[10px] font-semibold text-amber-300 bg-amber-500/15 px-2 py-0.5 rounded-md border border-amber-400/30';
          stTag.textContent = b.status === 'doubtful' ? 'Doubtful' : 'Revision Needed';
          tagRow.appendChild(sTag);
          tagRow.appendChild(stTag);

          const title = document.createElement('div');
          title.className = 'text-xs font-semibold text-[#f4f5f4] truncate';
          title.textContent = b.title;
          head.appendChild(tagRow);
          head.appendChild(title);

          const acts = document.createElement('div');
          acts.className = 'flex items-center gap-2 shrink-0';

          const pdfA = document.createElement('a');
          pdfA.href = `/vault?q=${encodeURIComponent(b.searchQuery || b.title)}`;
          pdfA.className = 'lg-spring text-center py-1.5 px-3 rounded-full btn-ink-secondary text-[11px] font-semibold';
          pdfA.textContent = 'PDFs →';

          const goalBtn = document.createElement('button');
          goalBtn.type = 'button';
          goalBtn.className = 'lg-spring py-1.5 px-3 rounded-full btn-ink-primary text-[11px] font-semibold';
          goalBtn.textContent = '+ Today’s Goal';
          goalBtn.addEventListener('click', () => {
            c.addDailyGoal(`Revise: ${b.title}`, c.mapPrepSubjectToGoalSubject(b.subjectId), true);
          });

          acts.appendChild(pdfA);
          acts.appendChild(goalBtn);
          card.appendChild(head);
          card.appendChild(acts);
          focusEl.appendChild(card);
        });
      }
    }
  }

  // --------------------------------------------------------------------------
  // TAB 2: BOOKMARKS & RECENTS (100% XSS-SAFE DOM BUILDER)
  // --------------------------------------------------------------------------
  function buildBookmarkRowElement(item, onRemove) {
    const row = document.createElement('div');
    row.className = 'lg-surface-content density-row rounded-2xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5';

    const info = document.createElement('div');
    info.className = 'min-w-0 space-y-0.5';

    const subj = document.createElement('span');
    subj.className = 'inline-block text-[10px] font-semibold text-[#a1a7a5] bg-white/[0.06] px-2 py-0.5 rounded-md border border-white/10';
    subj.textContent = String(item.subject || 'General');

    const title = document.createElement('div');
    title.className = 'text-xs sm:text-sm font-semibold text-[#f4f5f4] truncate';
    title.textContent = String(item.title || 'Study Document');

    const folder = document.createElement('div');
    folder.className = 'text-[11px] text-[#6d7572] truncate';
    folder.textContent = String(item.folder_path || item.folder || 'General');

    info.appendChild(subj);
    info.appendChild(title);
    info.appendChild(folder);

    const actions = document.createElement('div');
    actions.className = 'flex items-center gap-2 shrink-0';

    const openA = document.createElement('a');
    openA.href = `/vault?file=${encodeURIComponent(item.file_id || item.fileId)}`;
    openA.className = 'lg-spring px-3.5 py-1.5 rounded-full btn-ink-primary text-xs font-semibold';
    openA.textContent = 'Open PDF';

    const remBtn = document.createElement('button');
    remBtn.type = 'button';
    remBtn.className = 'lg-spring px-3 py-1.5 rounded-full btn-ink-secondary hover:text-rose-300 text-xs font-semibold';
    remBtn.textContent = 'Remove';
    const removeFn = typeof onRemove === 'function'
      ? onRemove
      : (onRemove && typeof onRemove.onRemove === 'function' ? onRemove.onRemove : null);
    if (removeFn) {
      remBtn.addEventListener('click', () => removeFn(item.file_id || item.fileId, item.title));
    }

    actions.appendChild(openA);
    actions.appendChild(remBtn);
    row.appendChild(info);
    row.appendChild(actions);
    return row;
  }

  function renderLibrary() {
    const c = core();
    const bmList = document.getElementById('dashBookmarksList');
    const recList = document.getElementById('dashRecentsList');
    const bmCount = document.getElementById('dashLibBookmarkCount');
    const recCount = document.getElementById('dashLibRecentCount');

    const items = Array.from(c.state.bookmarkedIds).map(id => c.findCatalogFileMeta(id));
    if (bmCount) bmCount.textContent = String(items.length);
    if (recCount) recCount.textContent = String(c.state.recents.length);

    if (bmList) {
      bmList.innerHTML = '';
      if (items.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'lg-surface-content rounded-2xl p-6 text-center text-xs text-[#6d7572]';
        empty.textContent = 'No saved PDFs yet. Save any PDF from the Vault or Today’s Picks.';
        bmList.appendChild(empty);
      } else {
        items.forEach(item => {
          bmList.appendChild(buildBookmarkRowElement(item, (fid, title) => c.toggleBookmark(fid, title)));
        });
      }
    }

    if (recList) {
      recList.innerHTML = '';
      if (c.state.recents.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'lg-surface-content rounded-2xl p-6 text-center text-xs text-[#6d7572]';
        empty.textContent = 'No recently viewed PDFs yet.';
        recList.appendChild(empty);
      } else {
        c.state.recents.forEach(item => {
          const row = document.createElement('div');
          row.className = 'lg-surface-content density-row rounded-2xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5';

          const info = document.createElement('div');
          info.className = 'min-w-0 space-y-0.5';
          const meta = document.createElement('div');
          meta.className = 'flex items-center gap-2';
          const subj = document.createElement('span');
          subj.className = 'text-[10px] font-semibold text-[#a1a7a5] bg-white/[0.06] px-2 py-0.5 rounded-md border border-white/10';
          subj.textContent = String(item.subject || 'General');
          const time = document.createElement('span');
          time.className = 'text-[10px] font-mono tabular-nums text-[#6d7572]';
          time.textContent = c.formatRelativeTime(item.viewedAt);
          meta.appendChild(subj);
          meta.appendChild(time);

          const title = document.createElement('div');
          title.className = 'text-xs sm:text-sm font-semibold text-[#f4f5f4] truncate';
          title.textContent = String(item.name || 'Study Document');
          info.appendChild(meta);
          info.appendChild(title);

          const resumeA = document.createElement('a');
          resumeA.href = `/vault?file=${encodeURIComponent(item.fileId)}`;
          resumeA.className = 'lg-spring self-start sm:self-center px-3.5 py-1.5 rounded-full btn-ink-primary text-xs font-semibold shrink-0';
          resumeA.textContent = 'Resume →';

          row.appendChild(info);
          row.appendChild(resumeA);
          recList.appendChild(row);
        });
      }
    }
  }

  // --------------------------------------------------------------------------
  // TAB 3: PROFILE
  // --------------------------------------------------------------------------
  function renderProfile() {
    const c = core();
    const guestCard = document.getElementById('dashProfileGuestCard');
    const signedInCard = document.getElementById('dashProfileSignedInCard');
    const signedIn = Boolean(c.state.user);

    if (guestCard) guestCard.classList.toggle('hidden', signedIn);
    if (signedInCard) signedInCard.classList.toggle('hidden', !signedIn);

    const schoolNoteInp = document.getElementById('dashLocalSchoolNoteInput');
    const targetPctInp = document.getElementById('dashLocalTargetPctInput');
    if (schoolNoteInp && document.activeElement !== schoolNoteInp) schoolNoteInp.value = c.state.prepSettings.schoolNote || '';
    if (targetPctInp && document.activeElement !== targetPctInp) targetPctInp.value = String(c.state.prepSettings.targetPercent || 90);

    if (!signedIn) return;
    const prof = c.state.profile || { display_name: 'ICSE Student', avatar_url: null, role: 'student', is_muted: false };
    const nameEl = document.getElementById('dashProfNameHeading');
    const emailEl = document.getElementById('dashProfEmailText');
    const modEl = document.getElementById('dashProfModBadge');
    const muteEl = document.getElementById('dashProfMutedNotice');
    const dispInp = document.getElementById('dashProfileDisplayNameInput');
    const avImg = document.getElementById('dashProfAvatarImg');
    const avInit = document.getElementById('dashProfAvatarInitials');

    if (nameEl) nameEl.textContent = prof.display_name || 'ICSE Student';
    if (emailEl) emailEl.textContent = (c.state.user && c.state.user.email) ? c.state.user.email : 'Signed in with Google';
    if (modEl) modEl.classList.toggle('hidden', prof.role !== 'admin');
    if (muteEl) muteEl.classList.toggle('hidden', !prof.is_muted);
    if (dispInp && document.activeElement !== dispInp) dispInp.value = prof.display_name || 'ICSE Student';
    c.applyAvatarElement(avImg, avInit, prof.avatar_url, prof.display_name);
  }

  // --------------------------------------------------------------------------
  // TAB 4: SETTINGS (PREDICTOR, APPEARANCE, BACKUP EXPORT/IMPORT, RESET)
  // --------------------------------------------------------------------------
  function renderSettings() {
    const c = core();
    const s = c.state.prepSettings;
    const ui = c.state.uiPrefs;

    const intS = document.getElementById('setInternalMarksSlider');
    const intL = document.getElementById('setInternalMarksVal');
    const langT = document.getElementById('setIncludeSecondLangToggle');
    const elecI = document.getElementById('setElectiveNameInput');
    const targI = document.getElementById('setTargetPercentInput');
    const chatSel = document.getElementById('setChatDesktopDefaultSelect');
    const densSel = document.getElementById('setDensitySelect');
    const glassT = document.getElementById('setReduceGlassToggle');

    if (intS) intS.value = String(s.internalMarks);
    if (intL) intL.textContent = `${s.internalMarks} / 20`;
    if (langT) langT.checked = Boolean(s.includeSecondLang);
    if (elecI && document.activeElement !== elecI) elecI.value = s.electiveName;
    if (targI && document.activeElement !== targI) targI.value = String(s.targetPercent);
    if (chatSel) chatSel.value = ui.chatDefaultDesktop || 'collapsed';
    if (densSel) densSel.value = ui.density || 'comfortable';
    if (glassT) glassT.checked = Boolean(ui.reduceGlass);
  }

  function renderAll() {
    renderOverview();
    renderLibrary();
    renderProfile();
    renderSettings();
  }

  document.addEventListener('DOMContentLoaded', async () => {
    const c = core();
    c.initPage('dashboard');
    if (window.PodhaChat) window.PodhaChat.init();

    switchTab(getTabFromHash(), false);
    window.addEventListener('hashchange', () => switchTab(getTabFromHash(), false));

    document.querySelectorAll('[data-dash-tab]').forEach(btn => {
      btn.addEventListener('click', () => switchTab(btn.getAttribute('data-dash-tab'), true));
    });

    // Inline 2-step Clear Recents confirmation (NO window.confirm)
    const clearRecBtn = document.getElementById('dashClearRecentsBtn');
    if (clearRecBtn) {
      clearRecBtn.addEventListener('click', () => {
        if (!confirmClearRecentsArmed) {
          confirmClearRecentsArmed = true;
          clearRecBtn.textContent = 'Click again to clear';
          clearRecBtn.classList.add('bg-rose-600', 'text-white');
          setTimeout(() => {
            confirmClearRecentsArmed = false;
            clearRecBtn.textContent = 'Clear History';
            clearRecBtn.classList.remove('bg-rose-600', 'text-white');
          }, 4000);
          return;
        }
        confirmClearRecentsArmed = false;
        clearRecBtn.textContent = 'Clear History';
        clearRecBtn.classList.remove('bg-rose-600', 'text-white');
        c.clearRecentlyViewed();
      });
    }

    // Profile actions
    const guestSignIn = document.getElementById('dashGuestSignInBtn');
    if (guestSignIn) guestSignIn.addEventListener('click', () => c.signInWithGoogle());
    const signOutBtn = document.getElementById('dashProfileSignOutBtn');
    if (signOutBtn) signOutBtn.addEventListener('click', () => c.signOut());
    const syncNowBtn = document.getElementById('dashSyncNowBtn');
    if (syncNowBtn) syncNowBtn.addEventListener('click', async () => {
      syncNowBtn.disabled = true;
      await c.syncAllCloudDataNow();
      syncNowBtn.disabled = false;
      c.showToast('Cloud sync complete', 'emerald');
    });

    const saveNameBtn = document.getElementById('dashSaveDisplayNameBtn');
    if (saveNameBtn) {
      saveNameBtn.addEventListener('click', async () => {
        const inp = document.getElementById('dashProfileDisplayNameInput');
        const fb = document.getElementById('dashDisplayNameFeedback');
        saveNameBtn.disabled = true;
        const res = await c.updateProfileDisplayName(inp ? inp.value : '');
        saveNameBtn.disabled = false;
        if (fb) {
          fb.classList.remove('hidden');
          fb.className = res.ok ? 'text-xs font-medium text-[#14b8a6]' : 'text-xs font-medium text-rose-400';
          fb.textContent = res.ok ? 'Display name updated!' : res.error;
        }
        if (res.ok) c.showToast('Display name saved', 'emerald');
      });
    }

    const saveLocalPrefBtn = document.getElementById('dashSaveLocalPrefsBtn');
    if (saveLocalPrefBtn) {
      saveLocalPrefBtn.addEventListener('click', () => {
        const note = document.getElementById('dashLocalSchoolNoteInput');
        const targ = document.getElementById('dashLocalTargetPctInput');
        c.updatePrepSettings({
          schoolNote: note ? note.value : '',
          targetPercent: targ ? Number(targ.value) : 90
        });
        c.showToast('Study preferences saved', 'emerald');
      });
    }

    // Settings controls
    const intS = document.getElementById('setInternalMarksSlider');
    if (intS) intS.addEventListener('input', () => c.updatePrepSettings({ internalMarks: Number(intS.value) }));
    const langT = document.getElementById('setIncludeSecondLangToggle');
    if (langT) langT.addEventListener('change', () => c.updatePrepSettings({ includeSecondLang: langT.checked }));
    const elecI = document.getElementById('setElectiveNameInput');
    if (elecI) elecI.addEventListener('change', () => c.updatePrepSettings({ electiveName: elecI.value }));
    const targI = document.getElementById('setTargetPercentInput');
    if (targI) targI.addEventListener('change', () => c.updatePrepSettings({ targetPercent: Number(targI.value) }));

    const chatSel = document.getElementById('setChatDesktopDefaultSelect');
    if (chatSel) chatSel.addEventListener('change', () => {
      c.saveUiPrefs({ chatDefaultDesktop: chatSel.value });
      try { localStorage.removeItem(c.STORAGE_KEYS.CHAT_SIDEBAR); } catch (_) {}
      c.showToast('Desktop chat preference updated');
    });
    const densSel = document.getElementById('setDensitySelect');
    if (densSel) densSel.addEventListener('change', () => {
      c.saveUiPrefs({ density: densSel.value });
      c.showToast(`List density: ${densSel.value}`);
    });
    const glassT = document.getElementById('setReduceGlassToggle');
    if (glassT) glassT.addEventListener('change', () => {
      c.saveUiPrefs({ reduceGlass: glassT.checked });
      c.showToast(glassT.checked ? 'Reduced glass effects enabled' : 'Liquid Glass effects restored');
    });

    // Data Export
    const exportBtn = document.getElementById('exportBackupBtn');
    if (exportBtn) {
      exportBtn.addEventListener('click', () => {
        const json = c.exportBackupJson();
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `podha-icse-backup-${c.getDateOffsetKey(0)}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        c.showToast('Exported backup JSON', 'emerald');
      });
    }

    // Data Import (strict 512 KB cap + schema validation, XSS-safe error text)
    const importBtn = document.getElementById('importBackupBtn');
    const importInput = document.getElementById('importBackupFileInput');
    const importStatus = document.getElementById('importBackupStatus');
    if (importBtn && importInput) {
      importBtn.addEventListener('click', () => importInput.click());
      importInput.addEventListener('change', () => {
        const file = importInput.files && importInput.files[0];
        importInput.value = '';
        if (!file) return;
        if (file.size > 512 * 1024) {
          if (importStatus) {
            importStatus.classList.remove('hidden');
            importStatus.className = 'text-xs font-medium text-rose-400';
            importStatus.textContent = 'File too large (maximum 512 KB).';
          }
          c.showToast('Backup exceeds 512 KB limit', 'rose');
          return;
        }
        const reader = new FileReader();
        reader.onload = () => {
          const result = c.validateAndImportBackupJson(String(reader.result || ''));
          if (importStatus) {
            importStatus.classList.remove('hidden');
            importStatus.className = result.ok ? 'text-xs font-medium text-[#14b8a6]' : 'text-xs font-medium text-rose-400';
            importStatus.textContent = result.ok ? 'Backup imported successfully!' : result.error;
          }
          c.showToast(result.ok ? 'Backup imported' : result.error, result.ok ? 'emerald' : 'rose');
        };
        reader.readAsText(file);
      });
    }

    // Inline 2-step Reset Local Progress (NO window.confirm)
    const resetBtn = document.getElementById('resetLocalProgressBtn');
    if (resetBtn) {
      resetBtn.addEventListener('click', () => {
        if (!confirmResetAllArmed) {
          confirmResetAllArmed = true;
          resetBtn.textContent = 'Click again to confirm full local reset';
          resetBtn.classList.add('bg-rose-600', 'text-white');
          setTimeout(() => {
            confirmResetAllArmed = false;
            resetBtn.textContent = 'Reset Local Progress';
            resetBtn.classList.remove('bg-rose-600', 'text-white');
          }, 4500);
          return;
        }
        confirmResetAllArmed = false;
        resetBtn.textContent = 'Reset Local Progress';
        resetBtn.classList.remove('bg-rose-600', 'text-white');
        c.resetAllLocalProgress();
      });
    }

    c.onAuthChange(() => renderAll());
    c.onDataChange(() => renderAll());

    await Promise.all([c.loadSyllabus(), c.loadCatalog()]);
    renderAll();
  });

  const PodhaDashboard = { buildBookmarkRowElement };
  global.PodhaDashboard = PodhaDashboard;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = PodhaDashboard;
  }
})(typeof window !== 'undefined' ? window : globalThis);
