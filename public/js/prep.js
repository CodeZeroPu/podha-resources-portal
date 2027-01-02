/**
 * PoDha ICSE — Dedicated ICSE Prep Tracker & CISCE Best-of-5 Controller (js/prep.js)
 * Reads ?subject= and ?status= query params on load; uses PodhaCore shared math & cloud sync.
 */
(function () {
  'use strict';

  let activeSubjectId = 'physics';
  let activeStatusFilter = 'all';
  let chapterSearchQuery = '';
  let showAllSubjectsOverview = false;
  let bestOf5Expanded = false;
  let editingState = null;

  function core() {
    return window.PodhaCore;
  }

  function syncAiPapersLinks() {
    const targetHref = activeSubjectId
      ? `/papers?subject=${encodeURIComponent(activeSubjectId)}`
      : '/papers';
    ['prepTopAiPapersTab', 'prepQuickAiPapersLink', 'prepHeroAiPaperBtn', 'prepBannerAiPapersBtn'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.href = targetHref;
    });
    const evalTab = document.getElementById('prepTopEvaluateTab');
    if (evalTab) {
      evalTab.href = activeSubjectId
        ? `/evaluate?subject=${encodeURIComponent(activeSubjectId)}`
        : '/evaluate';
    }
  }

  function syncUrl() {
    try {
      const url = new URL(window.location.href);
      if (activeSubjectId) url.searchParams.set('subject', activeSubjectId);
      if (activeStatusFilter && activeStatusFilter !== 'all') url.searchParams.set('status', activeStatusFilter);
      else url.searchParams.delete('status');
      window.history.replaceState({}, document.title, url.pathname + (url.search || ''));
    } catch (_) {}
    syncAiPapersLinks();
  }

  function getStatusMeta(status) {
    switch (status) {
      case 'completed': return { label: 'Completed', badgeClass: 'bg-[#14b8a6]/15 text-[#2dd4bf] border-[#14b8a6]/35' };
      case 'revision': return { label: 'Revision Needed', badgeClass: 'bg-amber-500/15 text-amber-300 border-amber-400/30' };
      case 'doubtful': return { label: 'Doubtful', badgeClass: 'bg-rose-500/15 text-rose-300 border-rose-400/30' };
      case 'in_progress': return { label: 'In Progress', badgeClass: 'bg-white/10 text-[#f4f5f4] border-white/20' };
      default: return { label: 'Not Started', badgeClass: 'bg-white/[0.04] text-[#6d7572] border-white/10' };
    }
  }

  function getActiveSubject() {
    const syl = core().state.syllabus;
    if (!syl || !Array.isArray(syl.subjects)) return null;
    return syl.subjects.find(s => s.subjectId === activeSubjectId) || syl.subjects[0];
  }

  function quickSetChapterStatus(chapterId, action) {
    const c = core();
    const cur = c.normalizeChapterProgress(c.state.prepProgress[chapterId]);
    let next = { ...cur };
    if (action === 'completed') {
      next.status = 'completed';
      if (c.computeChapterCompletion(cur) < 100) {
        next.theory = 100; next.practice = 100; next.pyq = 100; next.revision = 100;
      }
      if (next.timesRevised === 0) next.timesRevised = 1;
    } else if (action === 'revision') {
      next.status = 'revision';
      if (c.computeChapterCompletion(cur) === 0) {
        next.theory = 100; next.practice = 100; next.pyq = 50; next.revision = 20;
      }
    } else if (action === 'doubtful') {
      next.status = 'doubtful';
      if (c.computeChapterCompletion(cur) === 0) {
        next.theory = 50; next.practice = 0; next.pyq = 0; next.revision = 0;
      }
    } else if (action === 'clear') {
      next = { status: 'not_started', theory: 0, practice: 0, pyq: 0, revision: 0, timesRevised: 0 };
    }
    c.setChapterProgress(chapterId, next);
  }

  function renderBestOf5(pred) {
    const c = core();
    const settings = c.state.prepSettings;
    const totalBadge = document.getElementById('bestOf5PanelTotalPct');
    const slider = document.getElementById('prepInternalMarksSlider');
    const sliderLbl = document.getElementById('prepInternalMarksLabel');
    const langToggle = document.getElementById('prepIncludeSecondLangToggle');
    const elecInput = document.getElementById('prepElectiveNameInput');

    if (totalBadge) totalBadge.textContent = `${pred.predictedPercentage.toFixed(1)}%`;
    if (slider) slider.value = String(settings.internalMarks);
    if (sliderLbl) sliderLbl.textContent = `${settings.internalMarks} / 20`;
    if (langToggle) langToggle.checked = Boolean(settings.includeSecondLang);
    if (elecInput && document.activeElement !== elecInput) elecInput.value = settings.electiveName;

    const grid = document.getElementById('bestOf5GroupsGrid');
    if (grid) {
      grid.innerHTML = '';
      pred.groups.forEach(g => {
        const card = document.createElement('div');
        card.className = g.dropped
          ? 'rounded-2xl p-4 bg-white/[0.03] border border-white/[0.07] opacity-60 space-y-2'
          : 'lg-surface-content rounded-2xl p-4 border-[#14b8a6]/30 space-y-2';

        const top = document.createElement('div');
        top.className = 'flex items-start justify-between gap-2';
        const wrap = document.createElement('div');
        const nameEl = document.createElement('div');
        nameEl.className = 'text-xs font-bold text-[#f4f5f4]';
        nameEl.textContent = g.label;
        const subEl = document.createElement('div');
        subEl.className = 'text-[10px] font-medium text-[#6d7572]';
        subEl.textContent = g.compulsory ? 'Compulsory (Always Counted)' : (g.dropped ? 'Lowest Elective Group' : 'Counted in Best of 5');
        wrap.appendChild(nameEl);
        wrap.appendChild(subEl);

        const pill = document.createElement('span');
        pill.className = g.dropped
          ? 'px-2 py-0.5 rounded-full bg-white/[0.06] text-[#a1a7a5] border border-white/10 text-[10px] font-semibold shrink-0'
          : 'px-2 py-0.5 rounded-full bg-[#14b8a6]/15 text-[#2dd4bf] border border-[#14b8a6]/35 text-[10px] font-semibold shrink-0';
        pill.textContent = g.dropped ? 'Dropped (Lowest)' : '✓ Counted';

        top.appendChild(wrap);
        top.appendChild(pill);

        const row = document.createElement('div');
        row.className = 'flex items-baseline justify-between pt-1';
        const sc = document.createElement('span');
        sc.className = g.dropped ? 'text-xl font-bold font-mono tabular-nums text-[#6d7572]' : 'text-xl font-bold font-mono tabular-nums text-[#f4f5f4]';
        sc.textContent = `${g.score.toFixed(1)}%`;
        const rd = document.createElement('span');
        rd.className = 'text-[11px] font-mono tabular-nums text-[#6d7572]';
        rd.textContent = `Syllabus ${g.completionPct}%`;
        row.appendChild(sc);
        row.appendChild(rd);

        card.appendChild(top);
        card.appendChild(row);
        grid.appendChild(card);
      });
    }

    const boostersEl = document.getElementById('fastestScoreBoostersList');
    if (boostersEl) {
      boostersEl.innerHTML = '';
      if (pred.boosters.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'col-span-full text-xs text-[#6d7572] py-1';
        empty.textContent = 'Tag chapters as Doubtful or Revision Needed below to see your highest-impact score boosters.';
        boostersEl.appendChild(empty);
      } else {
        pred.boosters.forEach(b => {
          const box = document.createElement('div');
          box.className = 'lg-surface-content rounded-xl p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-3';

          const head = document.createElement('div');
          head.className = 'space-y-1 min-w-0';
          const brow = document.createElement('div');
          brow.className = 'flex items-center gap-2 flex-wrap';
          const sbadge = document.createElement('span');
          sbadge.className = 'text-[10px] font-semibold text-[#a1a7a5] bg-white/[0.06] border border-white/10 px-2 py-0.5 rounded-md';
          sbadge.textContent = b.subjectName;
          const stMeta = getStatusMeta(b.status);
          const stBadge = document.createElement('span');
          stBadge.className = `text-[10px] font-semibold px-2 py-0.5 rounded-md border ${stMeta.badgeClass}`;
          stBadge.textContent = stMeta.label;
          brow.appendChild(sbadge);
          brow.appendChild(stBadge);

          const t = document.createElement('div');
          t.className = 'text-xs font-semibold text-[#f4f5f4] truncate';
          t.textContent = b.title;
          head.appendChild(brow);
          head.appendChild(t);

          const addBtn = document.createElement('button');
          addBtn.type = 'button';
          addBtn.className = 'lg-spring py-1.5 px-3.5 rounded-full btn-ink-primary text-[11px] font-semibold shrink-0';
          addBtn.textContent = "+ Add to Today's Goals";
          addBtn.addEventListener('click', () => {
            c.addDailyGoal(`Revise: ${b.title}`, c.mapPrepSubjectToGoalSubject(b.subjectId), true);
          });

          box.appendChild(head);
          box.appendChild(addBtn);
          boostersEl.appendChild(box);
        });
      }
    }
  }

  function renderOverviewGrid(pred) {
    const c = core();
    const grid = document.getElementById('prepAllSubjectsOverviewGrid');
    const syl = c.state.syllabus;
    if (!grid || !syl) return;
    grid.innerHTML = '';

    syl.subjects.forEach(s => {
      const m = pred.subjectScores[s.subjectId] || { predictedScore: c.state.prepSettings.internalMarks, completionPct: 0, totalChapters: 0, completedChapters: 0, weakChapters: 0 };
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'text-left lg-surface-content lg-spring rounded-2xl p-4 space-y-3';
      card.addEventListener('click', () => {
        activeSubjectId = s.subjectId;
        showAllSubjectsOverview = false;
        syncUrl();
        renderPrep();
      });

      const top = document.createElement('div');
      top.className = 'flex items-start justify-between gap-2';
      const h = document.createElement('h3');
      h.className = 'text-sm font-bold text-[#f4f5f4]';
      h.textContent = m.name;
      const pill = document.createElement('span');
      pill.className = 'px-2 py-0.5 rounded-full bg-[#14b8a6]/15 text-[#2dd4bf] border border-[#14b8a6]/35 text-xs font-bold font-mono tabular-nums shrink-0';
      pill.textContent = `${m.predictedScore.toFixed(1)}%`;
      top.appendChild(h);
      top.appendChild(pill);

      const barTrack = document.createElement('div');
      barTrack.className = 'h-1.5 rounded-full bg-white/10 overflow-hidden';
      const barFill = document.createElement('div');
      barFill.className = 'h-full rounded-full bg-[#14b8a6]';
      barFill.style.width = `${m.completionPct}%`;
      barTrack.appendChild(barFill);

      const foot = document.createElement('div');
      foot.className = 'flex items-center justify-between text-[11px] text-[#6d7572] font-mono tabular-nums';
      const l = document.createElement('span');
      l.textContent = `${m.completedChapters}/${m.totalChapters} done (${m.completionPct}%)`;
      const r = document.createElement('span');
      r.className = m.weakChapters > 0 ? 'font-semibold text-rose-300' : 'text-[#f4f5f4] font-semibold';
      r.textContent = m.weakChapters > 0 ? `${m.weakChapters} doubt/revise` : 'Open →';
      foot.appendChild(l);
      foot.appendChild(r);

      card.appendChild(top);
      card.appendChild(barTrack);
      card.appendChild(foot);
      grid.appendChild(card);
    });
  }

  function renderChaptersGrid() {
    const c = core();
    const container = document.getElementById('prepChaptersContainer');
    const subj = getActiveSubject();
    if (!container || !subj) return;
    container.innerHTML = '';

    const filtered = (subj.chapters || []).filter(ch => {
      const p = c.normalizeChapterProgress(c.state.prepProgress[ch.id]);
      if (activeStatusFilter !== 'all' && p.status !== activeStatusFilter) return false;
      if (chapterSearchQuery) {
        const hay = `${ch.title} ${ch.unit || ''}`.toLowerCase();
        if (!hay.includes(chapterSearchQuery)) return false;
      }
      return true;
    });

    if (filtered.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'lg-surface-card rounded-2xl p-10 text-center space-y-1.5';
      const h = document.createElement('div');
      h.className = 'text-sm font-bold text-[#f4f5f4]';
      h.textContent = 'No chapters match this filter';
      const p = document.createElement('p');
      p.className = 'text-xs text-[#a1a7a5]';
      p.textContent = 'Switch back to All status or clear chapter search.';
      empty.appendChild(h);
      empty.appendChild(p);
      container.appendChild(empty);
      return;
    }

    const units = new Map();
    filtered.forEach(ch => {
      const u = ch.unit || 'Syllabus Chapters';
      if (!units.has(u)) units.set(u, []);
      units.get(u).push(ch);
    });

    units.forEach((unitChapters, unitName) => {
      const block = document.createElement('div');
      block.className = 'space-y-3';

      const uHead = document.createElement('div');
      uHead.className = 'flex items-center justify-between gap-2 px-1';
      const uTitle = document.createElement('h3');
      uTitle.className = 'text-sm font-bold text-[#f4f5f4]';
      uTitle.textContent = unitName;
      const uCount = document.createElement('span');
      uCount.className = 'px-2.5 py-0.5 rounded-full bg-white/[0.05] border border-white/10 text-[11px] font-mono tabular-nums text-[#a1a7a5]';
      uCount.textContent = `${unitChapters.length} ${unitChapters.length === 1 ? 'chapter' : 'chapters'}`;
      uHead.appendChild(uTitle);
      uHead.appendChild(uCount);

      const grid = document.createElement('div');
      grid.className = 'grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5';

      unitChapters.forEach(ch => {
        const p = c.normalizeChapterProgress(c.state.prepProgress[ch.id]);
        const pct = c.computeChapterCompletion(p);
        const stMeta = getStatusMeta(p.status);

        const card = document.createElement('article');
        card.className = 'lg-surface-content density-card rounded-2xl p-4 flex flex-col justify-between gap-3';

        const top = document.createElement('div');
        top.className = 'space-y-2.5';

        const hRow = document.createElement('div');
        hRow.className = 'flex items-start justify-between gap-2';
        const titleEl = document.createElement('h4');
        titleEl.className = 'text-sm font-semibold text-[#f4f5f4] leading-snug';
        titleEl.textContent = ch.title;
        const pctEl = document.createElement('span');
        pctEl.className = pct >= 100
          ? 'text-sm font-bold font-mono tabular-nums text-[#14b8a6] shrink-0'
          : 'text-sm font-bold font-mono tabular-nums text-[#f4f5f4] shrink-0';
        pctEl.textContent = `${pct}%`;
        hRow.appendChild(titleEl);
        hRow.appendChild(pctEl);

        const badges = document.createElement('div');
        badges.className = 'flex items-center gap-1.5 flex-wrap';
        const stPill = document.createElement('span');
        stPill.className = `px-2 py-0.5 rounded-md border text-[10px] font-semibold ${stMeta.badgeClass}`;
        stPill.textContent = stMeta.label;
        badges.appendChild(stPill);

        if (p.timesRevised > 0) {
          const rev = document.createElement('span');
          rev.className = 'px-2 py-0.5 rounded-md bg-white/[0.06] text-[#f4f5f4] border border-white/15 text-[10px] font-semibold font-mono tabular-nums';
          rev.textContent = `Rev ×${p.timesRevised}`;
          badges.appendChild(rev);
        }

        const stages = document.createElement('div');
        stages.className = 'grid grid-cols-4 gap-1.5';
        [['Notes', p.theory], ['Prac', p.practice], ['PYQs', p.pyq], ['Rev', p.revision]].forEach(([lbl, val]) => {
          const done = val >= 100;
          const chip = document.createElement('div');
          chip.className = done
            ? 'rounded-lg px-1.5 py-1 text-center bg-[#14b8a6]/15 border border-[#14b8a6]/35 text-[#2dd4bf]'
            : 'rounded-lg px-1.5 py-1 text-center bg-white/[0.03] border border-white/[0.08] text-[#6d7572]';
          const lEl = document.createElement('div');
          lEl.className = 'text-[9px] font-semibold uppercase';
          lEl.textContent = lbl;
          const vEl = document.createElement('div');
          vEl.className = 'text-[10px] font-bold font-mono tabular-nums';
          vEl.textContent = done ? '✓ 100%' : `${val}%`;
          chip.appendChild(lEl);
          chip.appendChild(vEl);
          stages.appendChild(chip);
        });

        top.appendChild(hRow);
        top.appendChild(badges);
        top.appendChild(stages);

        const bottom = document.createElement('div');
        bottom.className = 'space-y-2 pt-2.5 border-t border-white/[0.08]';

        const qBar = document.createElement('div');
        qBar.className = 'grid grid-cols-4 gap-1';
        [
          { action: 'completed', label: 'Done', active: p.status === 'completed', activeCls: 'bg-[#14b8a6] text-[#060708] border-[#14b8a6]', idleCls: 'bg-[#101314] hover:border-[#14b8a6]/50 text-[#a1a7a5] hover:text-[#2dd4bf] border-white/10' },
          { action: 'revision', label: 'Revise', active: p.status === 'revision', activeCls: 'bg-amber-400 text-[#060708] border-amber-400', idleCls: 'bg-[#101314] hover:border-amber-400/50 text-[#a1a7a5] hover:text-amber-300 border-white/10' },
          { action: 'doubtful', label: 'Doubt', active: p.status === 'doubtful', activeCls: 'bg-rose-500 text-white border-rose-500', idleCls: 'bg-[#101314] hover:border-rose-400/50 text-[#a1a7a5] hover:text-rose-300 border-white/10' },
          { action: 'clear', label: 'Clear', active: false, activeCls: '', idleCls: 'bg-[#101314] hover:bg-white/[0.08] text-[#6d7572] hover:text-[#f4f5f4] border-white/10' }
        ].forEach(qb => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = `lg-spring py-1 rounded-lg border text-[10px] font-semibold ${qb.active ? qb.activeCls : qb.idleCls}`;
          btn.textContent = qb.label;
          btn.addEventListener('click', () => quickSetChapterStatus(ch.id, qb.action));
          qBar.appendChild(btn);
        });

        const aRow = document.createElement('div');
        aRow.className = 'flex items-center justify-between gap-2';

        const upBtn = document.createElement('button');
        upBtn.type = 'button';
        upBtn.className = 'lg-spring flex-1 py-1.5 px-2.5 rounded-full btn-ink-primary text-[11px] font-semibold';
        upBtn.textContent = 'Update Progress';
        upBtn.addEventListener('click', () => openProgressModal(ch, subj));

        const pdfLink = document.createElement('a');
        pdfLink.href = `/vault?q=${encodeURIComponent(ch.searchQuery || ch.title)}`;
        pdfLink.className = 'lg-spring py-1.5 px-3 rounded-full btn-ink-secondary text-[11px] font-semibold shrink-0';
        pdfLink.textContent = 'Study PDFs →';

        aRow.appendChild(upBtn);
        aRow.appendChild(pdfLink);
        bottom.appendChild(qBar);
        bottom.appendChild(aRow);

        card.appendChild(top);
        card.appendChild(bottom);
        grid.appendChild(card);
      });

      block.appendChild(uHead);
      block.appendChild(grid);
      container.appendChild(block);
    });
  }

  function renderPrep() {
    const c = core();
    const syl = c.state.syllabus;
    if (!syl) return;
    const pred = c.computeCisceBestOf5Prediction(syl, c.state.prepProgress, c.state.prepSettings);
    const subj = getActiveSubject();
    if (!subj) return;

    const chapters = subj.chapters || [];
    const sums = { theory: 0, practice: 0, pyq: 0, revision: 0, overall: 0 };
    chapters.forEach(ch => {
      const p = c.normalizeChapterProgress(c.state.prepProgress[ch.id]);
      sums.theory += p.theory; sums.practice += p.practice; sums.pyq += p.pyq; sums.revision += p.revision;
      sums.overall += c.computeChapterCompletion(p);
    });
    const n = chapters.length || 1;
    const subjName = subj.subjectId === 'computer' ? c.state.prepSettings.electiveName : subj.name;

    const set = (id, txt) => { const el = document.getElementById(id); if (el) el.textContent = txt; };
    const setTile = (pId, bId, val) => {
      set(pId, `${val}%`);
      const bar = document.getElementById(bId);
      if (bar) bar.style.width = `${val}%`;
    };

    set('prepHeroSubjectTitle', showAllSubjectsOverview ? 'All ICSE Subjects Overview' : subjName);
    set('prepHeroSubtitle', `Overall syllabus: ${pred.overallSyllabusPercent}% complete across ${syl.subjects.length} ICSE subjects`);
    set('prepHeroSubjectPct', `${showAllSubjectsOverview ? pred.overallSyllabusPercent : Math.round(sums.overall / n)}%`);
    set('prepHeroPredictedPct', `${pred.predictedPercentage.toFixed(1)}%`);
    set('prepOverviewToggleBtn', showAllSubjectsOverview ? 'Back to Subject View' : 'All Subjects Overview');

    setTile('prepTileTheoryPct', 'prepTileTheoryBar', Math.round(sums.theory / n));
    setTile('prepTilePracticePct', 'prepTilePracticeBar', Math.round(sums.practice / n));
    setTile('prepTilePyqPct', 'prepTilePyqBar', Math.round(sums.pyq / n));
    setTile('prepTileRevisionPct', 'prepTileRevisionBar', Math.round(sums.revision / n));

    // Subject tabs
    const tabsEl = document.getElementById('prepSubjectTabs');
    if (tabsEl) {
      tabsEl.innerHTML = '';
      syl.subjects.forEach(s => {
        const scoreMeta = pred.subjectScores[s.subjectId] || { completionPct: 0 };
        const active = !showAllSubjectsOverview && s.subjectId === subj.subjectId;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = active
          ? 'lg-spring px-3.5 py-2 rounded-full lg-pill-active text-xs font-semibold whitespace-nowrap flex items-center gap-1.5 shrink-0'
          : 'lg-spring px-3.5 py-2 rounded-full obs-chip text-xs font-semibold whitespace-nowrap flex items-center gap-1.5 shrink-0';
        const lSpan = document.createElement('span');
        lSpan.textContent = s.subjectId === 'computer' ? c.state.prepSettings.electiveName.slice(0, 14) : (s.shortName || s.name);
        const pSpan = document.createElement('span');
        pSpan.className = active ? 'text-[10px] font-mono tabular-nums opacity-80' : 'text-[10px] font-mono tabular-nums text-[#6d7572]';
        pSpan.textContent = `${scoreMeta.completionPct}%`;
        btn.appendChild(lSpan);
        btn.appendChild(pSpan);
        btn.addEventListener('click', () => {
          activeSubjectId = s.subjectId;
          showAllSubjectsOverview = false;
          syncUrl();
          renderPrep();
        });
        tabsEl.appendChild(btn);
      });
    }

    // Status filter pills
    const counts = { all: chapters.length, completed: 0, revision: 0, doubtful: 0, in_progress: 0, not_started: 0 };
    chapters.forEach(ch => {
      const st = c.normalizeChapterProgress(c.state.prepProgress[ch.id]).status;
      if (counts[st] !== undefined) counts[st] += 1;
    });
    const pillsEl = document.getElementById('prepStatusFilterPills');
    if (pillsEl) {
      pillsEl.innerHTML = '';
      [['all', 'All'], ['completed', 'Completed'], ['revision', 'Revision Needed'], ['doubtful', 'Doubtful'], ['in_progress', 'In Progress'], ['not_started', 'Not Started']].forEach(([k, label]) => {
        const active = activeStatusFilter === k;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = active
          ? 'lg-spring shrink-0 px-3 py-1.5 rounded-full lg-pill-active text-xs font-semibold tabular-nums whitespace-nowrap'
          : 'lg-spring shrink-0 px-3 py-1.5 rounded-full obs-chip text-xs font-semibold tabular-nums whitespace-nowrap';
        btn.textContent = `${label} (${counts[k]})`;
        btn.addEventListener('click', () => {
          activeStatusFilter = k;
          syncUrl();
          renderPrep();
        });
        pillsEl.appendChild(btn);
      });
    }

    if (bestOf5Expanded) renderBestOf5(pred);

    const ov = document.getElementById('prepAllSubjectsOverviewGrid');
    const chWrap = document.getElementById('prepChaptersContainer');
    if (ov) ov.classList.toggle('hidden', !showAllSubjectsOverview);
    if (chWrap) chWrap.classList.toggle('hidden', showAllSubjectsOverview);
    syncAiPapersLinks();
    if (showAllSubjectsOverview) renderOverviewGrid(pred);
    else renderChaptersGrid();
  }

  // Modal helpers
  function syncModalInputs() {
    if (!editingState) return;
    const c = core();
    const pct = c.computeChapterCompletion(editingState);
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    set('chapterModalComputedPct', `${pct}%`);
    set('chapterModalRevisionsValue', String(editingState.timesRevised));
    const sel = document.getElementById('chapterModalStatusSelect');
    if (sel) sel.value = editingState.status;

    [['theory', 'sliderInputTheory', 'sliderLabelTheory'], ['practice', 'sliderInputPractice', 'sliderLabelPractice'], ['pyq', 'sliderInputPyq', 'sliderLabelPyq'], ['revision', 'sliderInputRevision', 'sliderLabelRevision']].forEach(([k, iId, lId]) => {
      const inp = document.getElementById(iId);
      const lbl = document.getElementById(lId);
      if (inp) inp.value = String(editingState[k]);
      if (lbl) lbl.textContent = `${editingState[k]}%`;
    });
  }

  function openProgressModal(chapter, subject) {
    const c = core();
    const cur = c.normalizeChapterProgress(c.state.prepProgress[chapter.id]);
    editingState = {
      chapterId: chapter.id,
      title: chapter.title,
      subjectName: subject.subjectId === 'computer' ? c.state.prepSettings.electiveName : subject.name,
      ...cur
    };
    const sEl = document.getElementById('chapterModalSubject');
    const tEl = document.getElementById('chapterModalTitle');
    if (sEl) sEl.textContent = editingState.subjectName;
    if (tEl) tEl.textContent = editingState.title;
    syncModalInputs();
    const modal = document.getElementById('chapterProgressModal');
    if (modal) {
      modal.classList.remove('hidden');
      document.body.classList.add('overflow-hidden');
    }
  }

  function closeProgressModal() {
    const modal = document.getElementById('chapterProgressModal');
    if (modal) modal.classList.add('hidden');
    document.body.classList.remove('overflow-hidden');
    editingState = null;
  }

  function updateSlider(stageKey, rawValue) {
    if (!editingState) return;
    const c = core();
    editingState[stageKey] = Math.max(0, Math.min(100, Math.round(Number(rawValue) || 0)));
    if (editingState.status !== 'doubtful' && editingState.status !== 'revision') {
      const pct = c.computeChapterCompletion(editingState);
      editingState.status = pct >= 100 ? 'completed' : (pct > 0 ? 'in_progress' : 'not_started');
    }
    syncModalInputs();
  }


  document.addEventListener('DOMContentLoaded', async () => {
    const c = core();
    c.initPage('prep');
    if (window.PodhaChat) window.PodhaChat.init();

    const params = new URLSearchParams(window.location.search);
    if (params.get('subject')) activeSubjectId = params.get('subject');
    if (params.get('status')) activeStatusFilter = params.get('status');

    // Wire buttons & modal
    const ovBtn = document.getElementById('prepOverviewToggleBtn');
    if (ovBtn) ovBtn.addEventListener('click', () => { showAllSubjectsOverview = !showAllSubjectsOverview; renderPrep(); });

    const toggleB5 = (force = null) => {
      bestOf5Expanded = force !== null ? force : !bestOf5Expanded;
      const p = document.getElementById('bestOf5BreakdownPanel');
      const l = document.getElementById('prepBestOf5ToggleLabel');
      if (p) p.classList.toggle('hidden', !bestOf5Expanded);
      if (l) l.textContent = bestOf5Expanded ? 'Hide' : 'Breakdown';
      if (bestOf5Expanded) renderPrep();
    };
    const b5Btn = document.getElementById('bestOf5ToggleBtn');
    if (b5Btn) b5Btn.addEventListener('click', () => toggleB5());
    const b5Hide = document.getElementById('hideBestOf5Btn');
    if (b5Hide) b5Hide.addEventListener('click', () => toggleB5(false));

    const intSlider = document.getElementById('prepInternalMarksSlider');
    if (intSlider) intSlider.addEventListener('input', () => c.updatePrepSettings({ internalMarks: Number(intSlider.value) }));
    const langToggle = document.getElementById('prepIncludeSecondLangToggle');
    if (langToggle) langToggle.addEventListener('change', () => c.updatePrepSettings({ includeSecondLang: langToggle.checked }));
    const elecInp = document.getElementById('prepElectiveNameInput');
    if (elecInp) elecInp.addEventListener('change', () => c.updatePrepSettings({ electiveName: elecInp.value }));

    const chSearch = document.getElementById('prepChapterSearchInput');
    if (chSearch) chSearch.addEventListener('input', () => { chapterSearchQuery = chSearch.value.trim().toLowerCase(); renderChaptersGrid(); });

    // Modal controls
    document.querySelectorAll('[data-close-chapter-modal]').forEach(el => el.addEventListener('click', closeProgressModal));
    const revMinus = document.getElementById('chapterRevMinusBtn');
    const revPlus = document.getElementById('chapterRevPlusBtn');
    if (revMinus) revMinus.addEventListener('click', () => { if (editingState) { editingState.timesRevised = Math.max(0, editingState.timesRevised - 1); syncModalInputs(); } });
    if (revPlus) revPlus.addEventListener('click', () => { if (editingState) { editingState.timesRevised = Math.min(99, editingState.timesRevised + 1); syncModalInputs(); } });
    const statusSel = document.getElementById('chapterModalStatusSelect');
    if (statusSel) statusSel.addEventListener('change', () => { if (editingState) { editingState.status = statusSel.value; syncModalInputs(); } });

    [['theory', 'sliderInputTheory'], ['practice', 'sliderInputPractice'], ['pyq', 'sliderInputPyq'], ['revision', 'sliderInputRevision']].forEach(([k, id]) => {
      const inp = document.getElementById(id);
      if (inp) inp.addEventListener('input', () => updateSlider(k, inp.value));
    });
    document.querySelectorAll('[data-mark-stage-done]').forEach(btn => {
      btn.addEventListener('click', () => updateSlider(btn.getAttribute('data-mark-stage-done'), 100));
    });

    const saveBtn = document.getElementById('saveChapterProgressBtn');
    if (saveBtn) saveBtn.addEventListener('click', () => {
      if (!editingState) return;
      const title = editingState.title;
      c.setChapterProgress(editingState.chapterId, editingState);
      closeProgressModal();
      c.showToast(`Updated progress: ${title}`, 'emerald');
    });

    document.addEventListener('keydown', (e) => {
      const modal = document.getElementById('chapterProgressModal');
      if (e.key === 'Escape' && modal && !modal.classList.contains('hidden')) {
        closeProgressModal();
      } else if (e.key === '/' && !['input', 'textarea', 'select'].includes((document.activeElement && document.activeElement.tagName || '').toLowerCase())) {
        e.preventDefault();
        if (chSearch) chSearch.focus();
      }
    });

    c.onDataChange(() => renderPrep());
    await c.loadSyllabus();
    syncAiPapersLinks();
    renderPrep();
  });
})();
