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

  // CISCE AI Paper Generator Studio State
  const AI_MAX_CHAPTERS = 15;
  let aiSubjectId = '';
  let aiSelectedChapters = new Set();
  let aiMarks = 40;
  let aiDifficulty = 'board';
  let aiStudioCollapsed = false;
  let aiRecentOpen = false;
  let aiGenerating = false;
  let aiQuota = {
    allowed: true,
    used: 0,
    remaining: 3,
    limit: 3,
    fullUsed: 0,
    fullRemaining: 1,
    fullLimit: 1,
    retryAfterSeconds: 0,
    globalExhausted: false
  };
  let aiRecentPapers = [];
  let aiCurrentPaper = null;
  let aiAllSolutionsVisible = false;
  let aiSeenPaperIds = [];
  let aiHydratedUserId = null;
  let aiCooldownUntilMs = 0;
  let aiCooldownTimerId = null;

  function core() {
    return window.PodhaCore;
  }

  function syncUrl() {
    try {
      const url = new URL(window.location.href);
      if (activeSubjectId) url.searchParams.set('subject', activeSubjectId);
      if (activeStatusFilter && activeStatusFilter !== 'all') url.searchParams.set('status', activeStatusFilter);
      else url.searchParams.delete('status');
      window.history.replaceState({}, document.title, url.pathname + (url.search || ''));
    } catch (_) {}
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

  // ==========================================================================
  // CISCE AI PAPER GENERATOR STUDIO (Signed-In Exclusive + XSS-Safe DOM)
  // ==========================================================================
  function getAiSubjectList() {
    const syl = core().state.syllabus;
    return syl && Array.isArray(syl.subjects) ? syl.subjects : [];
  }

  function getAiSubjectRecord(subjectId) {
    const list = getAiSubjectList();
    if (list.length === 0) return null;
    return list.find(s => s.subjectId === subjectId) || list[0];
  }

  function getAiSubjectDisplayName(subj) {
    if (!subj) return 'ICSE Subject';
    const c = core();
    if (subj.subjectId === 'computer' && c.state.prepSettings && c.state.prepSettings.electiveName) {
      return c.state.prepSettings.electiveName;
    }
    return subj.name || 'ICSE Subject';
  }

  function setDefaultChaptersForAiSubject(subj) {
    aiSelectedChapters = new Set();
    if (!subj || !Array.isArray(subj.chapters)) return;
    const c = core();
    const weak = subj.chapters.filter(ch => {
      const st = c.normalizeChapterProgress(c.state.prepProgress[ch.id]).status;
      return st === 'doubtful' || st === 'revision';
    });
    const seed = weak.length > 0 ? weak.slice(0, Math.min(5, AI_MAX_CHAPTERS)) : subj.chapters.slice(0, Math.min(3, subj.chapters.length));
    seed.forEach(ch => aiSelectedChapters.add(ch.title));
  }

  function getRemainingCooldownSeconds() {
    if (!aiCooldownUntilMs) return 0;
    const diff = Math.ceil((aiCooldownUntilMs - Date.now()) / 1000);
    return diff > 0 ? diff : 0;
  }

  function startAiCooldownTicker(seconds) {
    if (aiCooldownTimerId) {
      clearInterval(aiCooldownTimerId);
      aiCooldownTimerId = null;
    }
    const secs = Math.max(0, Math.ceil(Number(seconds) || 0));
    if (secs <= 0) {
      aiCooldownUntilMs = 0;
      renderAiQuotaAndControls();
      return;
    }
    aiCooldownUntilMs = Date.now() + secs * 1000;
    renderAiQuotaAndControls();
    aiCooldownTimerId = setInterval(() => {
      if (getRemainingCooldownSeconds() <= 0) {
        clearInterval(aiCooldownTimerId);
        aiCooldownTimerId = null;
        aiCooldownUntilMs = 0;
      }
      renderAiQuotaAndControls();
    }, 1000);
  }

  function applyServerQuota(rawQuota) {
    if (!rawQuota || typeof rawQuota !== 'object') return;
    const limit = Number.isFinite(Number(rawQuota.limit)) ? Number(rawQuota.limit) : 3;
    const used = Number.isFinite(Number(rawQuota.used)) ? Number(rawQuota.used) : 0;
    const remaining = Number.isFinite(Number(rawQuota.remaining)) ? Number(rawQuota.remaining) : Math.max(0, limit - used);
    const fullLimit = Number.isFinite(Number(rawQuota.fullLimit)) ? Number(rawQuota.fullLimit) : 1;
    const fullUsed = Number.isFinite(Number(rawQuota.fullUsed)) ? Number(rawQuota.fullUsed) : 0;
    const fullRemaining = Number.isFinite(Number(rawQuota.fullRemaining)) ? Number(rawQuota.fullRemaining) : Math.max(0, fullLimit - fullUsed);
    const retrySec = Number.isFinite(Number(rawQuota.retryAfterSeconds)) ? Math.max(0, Math.ceil(Number(rawQuota.retryAfterSeconds))) : 0;

    aiQuota = {
      allowed: Boolean(rawQuota.allowed),
      used,
      remaining,
      limit,
      fullUsed,
      fullRemaining,
      fullLimit,
      retryAfterSeconds: retrySec,
      globalExhausted: Boolean(rawQuota.globalExhausted)
    };

    // If user selected 80 marks and their 1/day 80-mark fresh slot is exhausted, cleanly step down default fresh selection to 40 marks
    if (aiQuota.fullRemaining <= 0 && aiMarks === 80) {
      aiMarks = 40;
    }

    if (retrySec > 0) {
      startAiCooldownTicker(retrySec);
    } else {
      renderAiStudio();
    }
  }

  function showAiError(msg) {
    const box = document.getElementById('aiPaperErrorBox');
    if (!box) return;
    if (!msg) {
      box.textContent = '';
      box.classList.add('hidden');
      return;
    }
    box.textContent = String(msg);
    box.classList.remove('hidden');
  }

  function renderAiSubjectSelect() {
    const sel = document.getElementById('aiPaperSubjectSelect');
    if (!sel) return;
    const subjects = getAiSubjectList();
    if (subjects.length === 0) return;

    if (!aiSubjectId || !subjects.some(s => s.subjectId === aiSubjectId)) {
      aiSubjectId = activeSubjectId && subjects.some(s => s.subjectId === activeSubjectId)
        ? activeSubjectId
        : subjects[0].subjectId;
      setDefaultChaptersForAiSubject(getAiSubjectRecord(aiSubjectId));
    }

    sel.replaceChildren();
    subjects.forEach(subj => {
      const opt = document.createElement('option');
      opt.value = subj.subjectId;
      opt.textContent = getAiSubjectDisplayName(subj);
      if (subj.subjectId === aiSubjectId) opt.selected = true;
      sel.appendChild(opt);
    });
  }

  function renderAiChapterChips() {
    const wrap = document.getElementById('aiPaperChapterChips');
    const countBadge = document.getElementById('aiPaperChapterCountBadge');
    const subj = getAiSubjectRecord(aiSubjectId);
    if (!wrap) return;
    wrap.replaceChildren();

    if (!subj || !Array.isArray(subj.chapters)) {
      if (countBadge) countBadge.textContent = `0 / ${AI_MAX_CHAPTERS} selected`;
      return;
    }

    const validTitles = new Set(subj.chapters.map(ch => ch.title));
    Array.from(aiSelectedChapters).forEach(t => {
      if (!validTitles.has(t)) aiSelectedChapters.delete(t);
    });

    if (countBadge) {
      countBadge.textContent = `${aiSelectedChapters.size} / ${AI_MAX_CHAPTERS} selected`;
    }

    const c = core();
    subj.chapters.forEach(ch => {
      const isSelected = aiSelectedChapters.has(ch.title);
      const st = c.normalizeChapterProgress(c.state.prepProgress[ch.id]).status;
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
      btn.className = isSelected
        ? 'lg-spring px-3 py-1.5 rounded-full lg-pill-active text-xs font-semibold inline-flex items-center gap-1.5'
        : 'lg-spring px-3 py-1.5 rounded-full obs-chip text-xs font-medium inline-flex items-center gap-1.5';

      const lbl = document.createElement('span');
      lbl.textContent = ch.title;
      btn.appendChild(lbl);

      if (st === 'doubtful' || st === 'revision') {
        const dot = document.createElement('span');
        dot.className = isSelected
          ? 'w-1.5 h-1.5 rounded-full bg-[#060708]'
          : (st === 'doubtful' ? 'w-1.5 h-1.5 rounded-full bg-rose-400' : 'w-1.5 h-1.5 rounded-full bg-amber-300');
        dot.title = st === 'doubtful' ? 'Marked Doubtful' : 'Marked Revision Needed';
        btn.appendChild(dot);
      }

      btn.addEventListener('click', () => {
        if (aiSelectedChapters.has(ch.title)) {
          aiSelectedChapters.delete(ch.title);
        } else {
          if (aiSelectedChapters.size >= AI_MAX_CHAPTERS) {
            c.showToast(`Select up to ${AI_MAX_CHAPTERS} chapters per paper`, 'amber');
            return;
          }
          aiSelectedChapters.add(ch.title);
        }
        showAiError('');
        renderAiChapterChips();
        renderAiQuotaAndControls();
      });

      wrap.appendChild(btn);
    });
  }

  function renderAiPatternAndDifficultyPills() {
    const signedIn = Boolean(core().state.user);
    const fullExhausted = signedIn && aiQuota.fullRemaining <= 0;

    document.querySelectorAll('[data-ai-marks]').forEach(btn => {
      const m = Number(btn.getAttribute('data-ai-marks'));
      const active = m === aiMarks;
      const is80Disabled = m === 80 && fullExhausted;
      btn.disabled = is80Disabled;
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
      btn.setAttribute('aria-disabled', is80Disabled ? 'true' : 'false');

      if (is80Disabled) {
        btn.className = 'ai-pattern-pill rounded-xl px-2.5 py-2 text-left obs-chip opacity-45 cursor-not-allowed';
      } else if (active) {
        btn.className = 'ai-pattern-pill lg-spring rounded-xl px-2.5 py-2 text-left lg-pill-active';
      } else {
        btn.className = 'ai-pattern-pill lg-spring rounded-xl px-2.5 py-2 text-left obs-chip';
      }
    });

    const sub80 = document.getElementById('aiPaperMarks80Sub');
    if (sub80) {
      sub80.textContent = fullExhausted ? '1/1 Daily Slot Used' : 'Full ICSE Board';
    }

    document.querySelectorAll('[data-ai-difficulty]').forEach(btn => {
      const d = btn.getAttribute('data-ai-difficulty');
      const active = d === aiDifficulty;
      btn.setAttribute('aria-checked', active ? 'true' : 'false');
      btn.className = active
        ? 'ai-diff-pill lg-spring flex-1 min-h-[38px] px-2.5 py-1.5 rounded-xl lg-pill-active text-[11px] font-semibold whitespace-nowrap'
        : 'ai-diff-pill lg-spring flex-1 min-h-[38px] px-2.5 py-1.5 rounded-xl obs-chip text-[11px] font-semibold whitespace-nowrap';
    });
  }

  function renderAiRecentPapersList() {
    const toggleBtn = document.getElementById('aiPaperRecentToggleBtn');
    const drawer = document.getElementById('aiPaperRecentDrawer');
    const listEl = document.getElementById('aiPaperRecentList');

    if (toggleBtn) {
      toggleBtn.textContent = `My Recent Papers (${aiRecentPapers.length})`;
      toggleBtn.setAttribute('aria-expanded', aiRecentOpen ? 'true' : 'false');
    }
    if (drawer) {
      drawer.classList.toggle('hidden', !aiRecentOpen);
    }
    if (!listEl) return;

    listEl.replaceChildren();
    if (aiRecentPapers.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'col-span-full text-xs text-[#6d7572] py-2';
      empty.textContent = 'Your generated CISCE practice papers will appear here for one-click reopening.';
      listEl.appendChild(empty);
      return;
    }

    const diffLabelMap = {
      board: 'Board Level',
      competency: 'Competency',
      tough_prelim: 'Tough Prelim'
    };

    aiRecentPapers.forEach(item => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'text-left rounded-xl bg-white/[0.04] hover:bg-white/[0.08] border border-white/10 p-3 flex items-start justify-between gap-2.5 lg-spring';

      const left = document.createElement('div');
      left.className = 'min-w-0 space-y-0.5';
      const title = document.createElement('div');
      title.className = 'text-xs font-bold text-[#f4f5f4] truncate';
      title.textContent = `${item.subject} — ${item.marks} Marks`;

      const chList = Array.isArray(item.chapters) ? item.chapters : [];
      const sub = document.createElement('div');
      sub.className = 'text-[11px] text-[#a1a7a5] truncate';
      sub.textContent = chList.length > 0
        ? `${chList.length} chapter${chList.length === 1 ? '' : 's'}: ${chList.slice(0, 2).join(', ')}${chList.length > 2 ? '...' : ''}`
        : 'CISCE Practice Paper';

      left.appendChild(title);
      left.appendChild(sub);

      const badge = document.createElement('span');
      badge.className = 'px-2 py-0.5 rounded-full bg-white/[0.06] border border-white/10 text-[10px] font-mono text-[#2dd4bf] shrink-0';
      badge.textContent = diffLabelMap[item.difficulty] || 'Board';

      btn.appendChild(left);
      btn.appendChild(badge);

      btn.addEventListener('click', () => {
        if (!item.paper) return;
        aiCurrentPaper = item.paper;
        aiAllSolutionsVisible = false;
        renderGeneratedPaper(item.paper, { cached: true, fromRecent: true });
        const sheet = document.getElementById('aiPaperResultSection');
        if (sheet) sheet.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });

      listEl.appendChild(btn);
    });
  }

  function renderAiQuotaAndControls() {
    const c = core();
    const signedIn = Boolean(c.state.user);
    const lockGate = document.getElementById('aiPaperLockGate');
    const signedInPanel = document.getElementById('aiPaperSignedInControls');
    const quotaPill = document.getElementById('aiPaperQuotaPill');
    const cooldownPill = document.getElementById('aiPaperCooldownPill');
    const quotaHint = document.getElementById('aiPaperQuotaHint');
    const genBtn = document.getElementById('aiPaperGenerateBtn');
    const freshBtn = document.getElementById('aiPaperFreshBtn');
    const loadingBox = document.getElementById('aiPaperLoadingBox');

    if (lockGate) lockGate.classList.toggle('hidden', signedIn);
    if (signedInPanel) signedInPanel.classList.toggle('hidden', !signedIn);
    if (loadingBox) loadingBox.classList.toggle('hidden', !aiGenerating);

    renderAiPatternAndDifficultyPills();
    if (!signedIn) return;

    const cooldownRem = getRemainingCooldownSeconds();

    if (quotaPill) {
      if (aiQuota.globalExhausted) {
        quotaPill.textContent = "Today's free AI pool is full • Cached papers unlimited";
      } else {
        quotaPill.textContent = `${aiQuota.remaining}/${aiQuota.limit} fresh papers left today \u2022 ${aiQuota.fullRemaining} full 80-mark left`;
      }
    }

    if (cooldownPill) {
      if (cooldownRem > 0) {
        cooldownPill.textContent = `Cooldown: ${cooldownRem}s`;
        cooldownPill.classList.remove('hidden');
      } else {
        cooldownPill.textContent = '';
        cooldownPill.classList.add('hidden');
      }
    }

    if (quotaHint) {
      if (aiQuota.globalExhausted) {
        quotaHint.textContent = "Today's site-wide 300/day free fresh pool is full (resets midnight IST). Cached topic sets remain unlimited.";
      } else if (aiQuota.remaining <= 0) {
        quotaHint.textContent = 'Daily limit of 3 fresh papers reached (resets midnight IST). Matching cached topic sets remain unlimited!';
      } else if (aiQuota.fullRemaining <= 0) {
        quotaHint.textContent = '1/1 daily fresh 80-mark slot used (resets midnight IST). 20 & 40-mark fresh papers and recent papers remain available.';
      } else {
        quotaHint.textContent = 'Matching cached topic sets open free with zero quota cost. Resets daily at midnight IST.';
      }
    }

    const noChapters = aiSelectedChapters.size === 0;
    if (genBtn) {
      genBtn.disabled = aiGenerating || noChapters;
      genBtn.textContent = aiGenerating ? 'Generating...' : 'Generate Paper';
    }

    if (freshBtn) {
      const freshBlocked =
        aiGenerating ||
        noChapters ||
        cooldownRem > 0 ||
        aiQuota.globalExhausted ||
        aiQuota.remaining <= 0 ||
        (aiMarks === 80 && aiQuota.fullRemaining <= 0);
      freshBtn.disabled = freshBlocked;
    }

    renderAiRecentPapersList();
  }

  function renderAiStudio() {
    renderAiSubjectSelect();
    renderAiChapterChips();
    renderAiQuotaAndControls();
  }

  async function getVerifiedAccessToken() {
    const c = core();
    if (!c.state.user || !c.state.supabase || !c.state.supabase.auth) return null;
    try {
      const { data } = await c.state.supabase.auth.getSession();
      const token = data && data.session && data.session.access_token;
      return typeof token === 'string' && token.trim() ? token.trim() : null;
    } catch (_) {
      return null;
    }
  }

  async function hydrateAiQuotaAndHistory(force = false) {
    const c = core();
    if (!c.state.user) {
      aiHydratedUserId = null;
      aiRecentPapers = [];
      renderAiQuotaAndControls();
      return;
    }
    if (!force && aiHydratedUserId === c.state.user.id) {
      renderAiQuotaAndControls();
      return;
    }

    const token = await getVerifiedAccessToken();
    if (!token) {
      renderAiQuotaAndControls();
      return;
    }

    try {
      const res = await fetch('/api/ai-paper', {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json'
        }
      });
      if (!res.ok) return;
      const data = await res.json();
      aiHydratedUserId = c.state.user.id;
      if (Array.isArray(data.recentPapers)) {
        aiRecentPapers = data.recentPapers;
      }
      if (data.quota) {
        applyServerQuota(data.quota);
      } else {
        renderAiQuotaAndControls();
      }
    } catch (_) {
      renderAiQuotaAndControls();
    }
  }

  function formatDurationLabel(minutes) {
    const m = Number(minutes) || 75;
    if (m === 120) return 'Two hours (120 mins)';
    if (m === 75) return '1 hr 15 mins (75 mins)';
    if (m === 45) return '45 minutes';
    return `${m} minutes`;
  }

  /**
   * Renders a CISCE Question Paper into #aiPaperPrintSheet using 100% XSS-safe
   * document.createElement + textContent calls (ZERO innerHTML on AI strings).
   */
  function renderGeneratedPaper(paper, meta = {}) {
    const resultSection = document.getElementById('aiPaperResultSection');
    const sheet = document.getElementById('aiPaperPrintSheet');
    const sourceBadge = document.getElementById('aiPaperSourceBadge');
    const toggleAllBtn = document.getElementById('aiPaperToggleAllSolutionsBtn');
    const includeCheckbox = document.getElementById('aiPaperIncludeMarkingCheckbox');

    if (!resultSection || !sheet || !paper) return;
    resultSection.classList.remove('hidden');

    if (sourceBadge) {
      if (meta.fromRecent) {
        sourceBadge.textContent = 'Opened from My Recent Papers';
      } else if (meta.cached) {
        sourceBadge.textContent = 'Cached Topic Set \u2022 0 Quota Used';
      } else {
        sourceBadge.textContent = 'Fresh CISCE Paper Generated';
      }
    }

    if (includeCheckbox) {
      sheet.classList.toggle('print-include-solutions', Boolean(includeCheckbox.checked));
    }

    sheet.replaceChildren();

    // 1. Official CISCE Examination Header
    const header = document.createElement('header');
    header.className = 'ai-exam-header';

    const boardEyebrow = document.createElement('div');
    boardEyebrow.className = 'ai-exam-board-eyebrow';
    boardEyebrow.textContent = 'INDIAN CERTIFICATE OF SECONDARY EDUCATION (CLASS X) \u2014 PRACTICE PAPER';

    const titleEl = document.createElement('h3');
    titleEl.className = 'ai-exam-title';
    titleEl.textContent = String(paper.title || `ICSE Class X \u2014 ${paper.subject || 'Practice'} Paper`);

    const scopeEl = document.createElement('div');
    scopeEl.className = 'ai-exam-scope';
    const chaptersArr = Array.isArray(paper.chapters) ? paper.chapters : [];
    scopeEl.textContent = `Chapters: ${chaptersArr.join(' \u2022 ')}`;

    const metaRow = document.createElement('div');
    metaRow.className = 'ai-exam-meta-bar';
    const maxMarksSpan = document.createElement('span');
    maxMarksSpan.textContent = `Maximum Marks: ${paper.maxMarks}`;
    const timeAllowedSpan = document.createElement('span');
    timeAllowedSpan.textContent = `Time Allowed: ${formatDurationLabel(paper.durationMinutes)}`;
    metaRow.appendChild(maxMarksSpan);
    metaRow.appendChild(timeAllowedSpan);

    header.appendChild(boardEyebrow);
    header.appendChild(titleEl);
    header.appendChild(scopeEl);
    header.appendChild(metaRow);
    sheet.appendChild(header);

    // 2. General Instructions Box
    if (Array.isArray(paper.generalInstructions) && paper.generalInstructions.length > 0) {
      const instBox = document.createElement('section');
      instBox.className = 'ai-exam-instructions';

      const instHeading = document.createElement('div');
      instHeading.className = 'ai-exam-instructions-title';
      instHeading.textContent = 'General Instructions:';
      instBox.appendChild(instHeading);

      const ul = document.createElement('ul');
      ul.className = 'ai-exam-instructions-list';
      paper.generalInstructions.forEach(line => {
        const li = document.createElement('li');
        li.textContent = String(line);
        ul.appendChild(li);
      });
      instBox.appendChild(ul);
      sheet.appendChild(instBox);
    }

    // Track per-question marking scheme toggles for Show All / Hide All
    const questionToggleControllers = [];

    // 3. Sections & Questions
    const sections = Array.isArray(paper.sections) ? paper.sections : [];
    sections.forEach(sec => {
      const secEl = document.createElement('section');
      secEl.className = 'ai-exam-section';

      const secHeader = document.createElement('div');
      secHeader.className = 'ai-exam-section-header';

      const secTitle = document.createElement('h4');
      secTitle.className = 'ai-exam-section-name';
      secTitle.textContent = `${String(sec.name || 'Section').toUpperCase()} (${sec.marks} Marks)`;

      const secSub = document.createElement('div');
      secSub.className = 'ai-exam-section-subtitle';
      secSub.textContent = String(sec.subtitle || '');

      secHeader.appendChild(secTitle);
      if (sec.subtitle) secHeader.appendChild(secSub);
      secEl.appendChild(secHeader);

      const questions = Array.isArray(sec.questions) ? sec.questions : [];
      questions.forEach(q => {
        const qBlock = document.createElement('div');
        qBlock.className = 'ai-exam-question';

        const qHead = document.createElement('div');
        qHead.className = 'ai-exam-question-head';

        const qLeft = document.createElement('div');
        qLeft.className = 'ai-exam-question-title-wrap';
        const qNum = document.createElement('span');
        qNum.className = 'ai-exam-question-number';
        qNum.textContent = String(q.number || 'Question');
        qLeft.appendChild(qNum);

        if (q.stem) {
          const qStem = document.createElement('span');
          qStem.className = 'ai-exam-question-stem';
          qStem.textContent = ` \u2014 ${String(q.stem)}`;
          qLeft.appendChild(qStem);
        }

        const qTotalMarks = document.createElement('span');
        qTotalMarks.className = 'ai-exam-marks-tag ai-exam-marks-tag--question';
        qTotalMarks.textContent = `[${q.marks}]`;

        qHead.appendChild(qLeft);
        qHead.appendChild(qTotalMarks);
        qBlock.appendChild(qHead);

        const subpartsList = document.createElement('div');
        subpartsList.className = 'ai-exam-subparts';

        const markingEntries = [];
        const subparts = Array.isArray(q.subparts) ? q.subparts : [];

        subparts.forEach(sp => {
          const spRow = document.createElement('div');
          spRow.className = 'ai-exam-subpart';

          const spMain = document.createElement('div');
          spMain.className = 'ai-exam-subpart-line';

          const spLabel = document.createElement('span');
          spLabel.className = 'ai-exam-subpart-label';
          spLabel.textContent = String(sp.label || '');

          const spBody = document.createElement('div');
          spBody.className = 'ai-exam-subpart-body';

          const spPrompt = document.createElement('p');
          spPrompt.className = 'ai-exam-subpart-prompt';
          spPrompt.textContent = String(sp.prompt || '');
          spBody.appendChild(spPrompt);

          if (Array.isArray(sp.options) && sp.options.length > 0) {
            const optsGrid = document.createElement('div');
            optsGrid.className = 'ai-exam-options-grid';
            sp.options.forEach(optStr => {
              const optItem = document.createElement('div');
              optItem.className = 'ai-exam-option';
              optItem.textContent = String(optStr);
              optsGrid.appendChild(optItem);
            });
            spBody.appendChild(optsGrid);
          }

          const spMarks = document.createElement('span');
          spMarks.className = 'ai-exam-marks-tag';
          spMarks.textContent = `[${sp.marks}]`;

          spMain.appendChild(spLabel);
          spMain.appendChild(spBody);
          spMain.appendChild(spMarks);
          spRow.appendChild(spMain);
          subpartsList.appendChild(spRow);

          if (sp.markingScheme) {
            markingEntries.push({
              label: String(sp.label || ''),
              marks: sp.marks,
              scheme: String(sp.markingScheme)
            });
          }
        });

        qBlock.appendChild(subpartsList);

        // Per-question Reveal Marking Scheme toggle + Marking Scheme Box
        if (markingEntries.length > 0) {
          const revealWrap = document.createElement('div');
          revealWrap.className = 'ai-exam-solution-controls ai-no-print';

          const revealBtn = document.createElement('button');
          revealBtn.type = 'button';
          revealBtn.className = 'ai-reveal-scheme-btn lg-spring';
          revealBtn.setAttribute('aria-expanded', 'false');
          revealBtn.textContent = 'Reveal Marking Scheme';
          revealWrap.appendChild(revealBtn);
          qBlock.appendChild(revealWrap);

          const schemeBox = document.createElement('div');
          schemeBox.className = 'ai-question-marking-box is-collapsed';

          const schemeHeading = document.createElement('div');
          schemeHeading.className = 'ai-question-marking-title';
          schemeHeading.textContent = `CISCE Examiner Marking Scheme \u2014 ${String(q.number || 'Question')}`;
          schemeBox.appendChild(schemeHeading);

          const schemeList = document.createElement('div');
          schemeList.className = 'ai-question-marking-list';
          markingEntries.forEach(entry => {
            const itemRow = document.createElement('div');
            itemRow.className = 'ai-question-marking-row';

            const itemLbl = document.createElement('span');
            itemLbl.className = 'ai-question-marking-label';
            itemLbl.textContent = `${entry.label} [${entry.marks}]`;

            const itemText = document.createElement('span');
            itemText.className = 'ai-question-marking-text';
            itemText.textContent = entry.scheme;

            itemRow.appendChild(itemLbl);
            itemRow.appendChild(itemText);
            schemeList.appendChild(itemRow);
          });
          schemeBox.appendChild(schemeList);
          qBlock.appendChild(schemeBox);

          let open = false;
          const setOpen = (nextState) => {
            open = Boolean(nextState);
            schemeBox.classList.toggle('is-collapsed', !open);
            revealBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
            revealBtn.textContent = open ? 'Hide Marking Scheme' : 'Reveal Marking Scheme';
          };

          revealBtn.addEventListener('click', () => {
            setOpen(!open);
            const everyOpen = questionToggleControllers.every(ctrl => ctrl.isOpen());
            aiAllSolutionsVisible = everyOpen;
            if (toggleAllBtn) {
              toggleAllBtn.textContent = aiAllSolutionsVisible ? 'Hide All Solutions' : 'Show All Solutions';
            }
          });

          questionToggleControllers.push({
            setOpen,
            isOpen: () => open
          });
        }

        secEl.appendChild(qBlock);
      });

      sheet.appendChild(secEl);
    });

    if (toggleAllBtn) {
      toggleAllBtn.textContent = aiAllSolutionsVisible ? 'Hide All Solutions' : 'Show All Solutions';
      toggleAllBtn.onclick = () => {
        aiAllSolutionsVisible = !aiAllSolutionsVisible;
        questionToggleControllers.forEach(ctrl => ctrl.setOpen(aiAllSolutionsVisible));
        toggleAllBtn.textContent = aiAllSolutionsVisible ? 'Hide All Solutions' : 'Show All Solutions';
      };
    }
  }

  async function requestAiPaperGeneration(forceFresh) {
    const c = core();
    if (!c.state.user) {
      c.showToast('Sign in free with Google to generate CISCE papers', 'amber');
      return;
    }
    if (aiGenerating) return;

    const subj = getAiSubjectRecord(aiSubjectId);
    if (!subj) return;

    const chapters = Array.from(aiSelectedChapters);
    if (chapters.length === 0) {
      showAiError('Please select at least 1 chapter before generating a paper.');
      return;
    }

    const token = await getVerifiedAccessToken();
    if (!token) {
      showAiError('Your sign-in session expired. Please sign in again.');
      return;
    }

    aiGenerating = true;
    showAiError('');
    renderAiQuotaAndControls();

    try {
      const res = await fetch('/api/ai-paper', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({
          subject: getAiSubjectDisplayName(subj),
          chapters,
          marks: aiMarks,
          difficulty: aiDifficulty,
          forceFresh: Boolean(forceFresh),
          excludePaperIds: aiSeenPaperIds.slice(-15)
        })
      });

      const data = await res.json().catch(() => ({}));
      if (data && data.quota) {
        applyServerQuota(data.quota);
      }

      if (!res.ok) {
        if (res.status === 429 && data && data.retryAfterSeconds) {
          startAiCooldownTicker(data.retryAfterSeconds);
        }
        showAiError((data && data.error) || 'Could not generate test paper right now. Please try again.');
        return;
      }

      if (!data || !data.paper) {
        showAiError('Received an empty paper response. Please try again.');
        return;
      }

      if (data.paperId && !aiSeenPaperIds.includes(data.paperId)) {
        aiSeenPaperIds.push(data.paperId);
      }

      aiCurrentPaper = data.paper;
      aiAllSolutionsVisible = false;

      if (!data.cached) {
        // Start local 20-second cooldown indicator immediately after a fresh generation
        startAiCooldownTicker(20);
        if (data.paperId) {
          aiRecentPapers = [
            {
              id: data.paperId,
              subject: data.paper.subject,
              chapters: data.paper.chapters,
              marks: data.paper.maxMarks,
              difficulty: data.paper.difficulty,
              createdAt: new Date().toISOString(),
              paper: data.paper
            },
            ...aiRecentPapers.filter(p => p.id !== data.paperId)
          ].slice(0, 10);
        }
      }

      renderGeneratedPaper(data.paper, { cached: Boolean(data.cached), fromRecent: false });
      c.showToast(
        data.cached ? 'Loaded cached CISCE paper (0 quota used)' : 'Generated fresh CISCE practice paper',
        'emerald'
      );

      const resultEl = document.getElementById('aiPaperResultSection');
      if (resultEl) {
        resultEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    } catch (_) {
      showAiError('Network error while contacting the CISCE paper generator. Please check your connection.');
    } finally {
      aiGenerating = false;
      renderAiQuotaAndControls();
    }
  }

  function triggerAiPaperPrint() {
    if (!aiCurrentPaper) return;
    const sheet = document.getElementById('aiPaperPrintSheet');
    const includeCheckbox = document.getElementById('aiPaperIncludeMarkingCheckbox');
    if (sheet && includeCheckbox) {
      sheet.classList.toggle('print-include-solutions', Boolean(includeCheckbox.checked));
    }
    document.body.classList.add('printing-ai-paper');
    const cleanup = () => {
      document.body.classList.remove('printing-ai-paper');
      window.removeEventListener('afterprint', cleanup);
    };
    window.addEventListener('afterprint', cleanup);
    window.print();
    setTimeout(cleanup, 1500);
  }

  function initAiPaperStudioControls() {
    const c = core();

    const collapseBtn = document.getElementById('aiPaperCollapseConfigBtn');
    const configBody = document.getElementById('aiPaperConfiguratorBody');
    if (collapseBtn && configBody) {
      collapseBtn.addEventListener('click', () => {
        aiStudioCollapsed = !aiStudioCollapsed;
        configBody.classList.toggle('hidden', aiStudioCollapsed);
        collapseBtn.setAttribute('aria-expanded', aiStudioCollapsed ? 'false' : 'true');
        collapseBtn.textContent = aiStudioCollapsed ? 'Expand Studio' : 'Collapse Studio';
      });
    }

    const subjSelect = document.getElementById('aiPaperSubjectSelect');
    if (subjSelect) {
      subjSelect.addEventListener('change', () => {
        aiSubjectId = subjSelect.value;
        setDefaultChaptersForAiSubject(getAiSubjectRecord(aiSubjectId));
        showAiError('');
        renderAiStudio();
      });
    }

    document.querySelectorAll('[data-ai-marks]').forEach(btn => {
      btn.addEventListener('click', () => {
        if (btn.disabled) return;
        const m = Number(btn.getAttribute('data-ai-marks'));
        if ([20, 40, 80].includes(m)) {
          aiMarks = m;
          showAiError('');
          renderAiQuotaAndControls();
        }
      });
    });

    document.querySelectorAll('[data-ai-difficulty]').forEach(btn => {
      btn.addEventListener('click', () => {
        const d = btn.getAttribute('data-ai-difficulty');
        if (['board', 'competency', 'tough_prelim'].includes(d)) {
          aiDifficulty = d;
          showAiError('');
          renderAiPatternAndDifficultyPills();
        }
      });
    });

    const selectAllBtn = document.getElementById('aiPaperSelectAllBtn');
    if (selectAllBtn) {
      selectAllBtn.addEventListener('click', () => {
        const subj = getAiSubjectRecord(aiSubjectId);
        if (!subj || !Array.isArray(subj.chapters)) return;
        aiSelectedChapters = new Set(subj.chapters.slice(0, AI_MAX_CHAPTERS).map(ch => ch.title));
        if (subj.chapters.length > AI_MAX_CHAPTERS) {
          c.showToast(`Selected first ${AI_MAX_CHAPTERS} chapters (max per paper)`, 'emerald');
        }
        showAiError('');
        renderAiChapterChips();
        renderAiQuotaAndControls();
      });
    }

    const selectWeakBtn = document.getElementById('aiPaperSelectWeakBtn');
    if (selectWeakBtn) {
      selectWeakBtn.addEventListener('click', () => {
        const subj = getAiSubjectRecord(aiSubjectId);
        if (!subj || !Array.isArray(subj.chapters)) return;
        const weak = subj.chapters.filter(ch => {
          const st = c.normalizeChapterProgress(c.state.prepProgress[ch.id]).status;
          return st === 'doubtful' || st === 'revision';
        });
        if (weak.length === 0) {
          c.showToast('No chapters tagged Doubtful or Revision Needed in this subject yet', 'amber');
          return;
        }
        aiSelectedChapters = new Set(weak.slice(0, AI_MAX_CHAPTERS).map(ch => ch.title));
        showAiError('');
        renderAiChapterChips();
        renderAiQuotaAndControls();
      });
    }

    const clearBtn = document.getElementById('aiPaperClearChaptersBtn');
    if (clearBtn) {
      clearBtn.addEventListener('click', () => {
        aiSelectedChapters = new Set();
        renderAiChapterChips();
        renderAiQuotaAndControls();
      });
    }

    const signInGateBtn = document.getElementById('aiPaperSignInGateBtn');
    if (signInGateBtn) {
      signInGateBtn.addEventListener('click', () => {
        c.signInWithGoogle();
      });
    }

    const genBtn = document.getElementById('aiPaperGenerateBtn');
    if (genBtn) {
      genBtn.addEventListener('click', () => requestAiPaperGeneration(false));
    }

    const freshBtn = document.getElementById('aiPaperFreshBtn');
    if (freshBtn) {
      freshBtn.addEventListener('click', () => requestAiPaperGeneration(true));
    }

    const recentToggle = document.getElementById('aiPaperRecentToggleBtn');
    if (recentToggle) {
      recentToggle.addEventListener('click', () => {
        aiRecentOpen = !aiRecentOpen;
        renderAiRecentPapersList();
      });
    }

    const recentClose = document.getElementById('aiPaperCloseRecentBtn');
    if (recentClose) {
      recentClose.addEventListener('click', () => {
        aiRecentOpen = false;
        renderAiRecentPapersList();
      });
    }

    const includeCheckbox = document.getElementById('aiPaperIncludeMarkingCheckbox');
    if (includeCheckbox) {
      includeCheckbox.addEventListener('change', () => {
        const sheet = document.getElementById('aiPaperPrintSheet');
        if (sheet) {
          sheet.classList.toggle('print-include-solutions', Boolean(includeCheckbox.checked));
        }
      });
    }

    const printBtn = document.getElementById('aiPaperPrintBtn');
    if (printBtn) {
      printBtn.addEventListener('click', triggerAiPaperPrint);
    }

    c.onAuthChange(() => {
      showAiError('');
      hydrateAiQuotaAndHistory(false);
    });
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

    initAiPaperStudioControls();
    c.onDataChange(() => {
      renderPrep();
      renderAiStudio();
    });
    await c.loadSyllabus();
    aiSubjectId = activeSubjectId;
    setDefaultChaptersForAiSubject(getAiSubjectRecord(aiSubjectId));
    renderPrep();
    renderAiStudio();
    if (c.state.user) {
      hydrateAiQuotaAndHistory(false);
    }
  });
})();
