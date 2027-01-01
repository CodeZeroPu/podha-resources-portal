/**
 * PoDha ICSE — Official CISCE ICSE 2027 Board Exam Countdown & Date Sheet (js/countdown.js)
 * - Centralized IST (+05:30) 2027 examination schedule (15 official papers)
 * - Smart 'Next Paper' auto-rollover mode + persistent pin-any-subject selector (podha_countdown_target)
 * - Drift-free Date.now() ticker that pauses cleanly when document.hidden is true
 * - Mounts full Obsidian archival card ([data-countdown-mount="hero"]) and compact strip ([data-countdown-mount="strip"])
 * - Includes full interactive '2027 Date Sheet' modal with days-remaining pills
 * - 100% XSS-safe DOM construction (createElement + textContent only)
 */
(function (global) {
  'use strict';

  const STORAGE_KEY = 'podha_countdown_target';
  // Academic board-prep sprint baseline (1 Nov 2026 IST) for smooth sprint progress calculation
  const SPRINT_BASELINE_MS = Date.parse('2026-11-01T00:00:00+05:30');

  const ICSE_2027_TIMETABLE = [
    {
      id: 'english_1',
      title: 'English Language',
      detail: 'Paper 1 · 2 hrs',
      shortLabel: 'English Language (P1)',
      durationHours: 2,
      iso: '2027-02-15T10:15:00+05:30'
    },
    {
      id: 'english_2',
      title: 'Literature in English',
      detail: 'Paper 2 · 2 hrs',
      shortLabel: 'English Literature (P2)',
      durationHours: 2,
      iso: '2027-02-18T10:15:00+05:30'
    },
    {
      id: 'maths',
      title: 'Mathematics',
      detail: '3 hrs',
      shortLabel: 'Mathematics',
      durationHours: 3,
      iso: '2027-02-22T10:15:00+05:30'
    },
    {
      id: 'robotics_ai',
      title: 'Robotics & AI / Group III Sec B',
      detail: '2 hrs',
      shortLabel: 'Robotics & AI (Grp III-B)',
      durationHours: 2,
      iso: '2027-02-24T10:15:00+05:30'
    },
    {
      id: 'history_civics',
      title: 'History & Civics',
      detail: 'H.C.G. Paper 1 · 2 hrs',
      shortLabel: 'History & Civics',
      durationHours: 2,
      iso: '2027-02-26T10:15:00+05:30'
    },
    {
      id: 'geography',
      title: 'Geography',
      detail: 'H.C.G. Paper 2 · 2 hrs',
      shortLabel: 'Geography',
      durationHours: 2,
      iso: '2027-03-01T10:15:00+05:30'
    },
    {
      id: 'hindi',
      title: 'Hindi',
      detail: '3 hrs',
      shortLabel: 'Hindi',
      durationHours: 3,
      iso: '2027-03-04T10:15:00+05:30'
    },
    {
      id: 'physics',
      title: 'Physics',
      detail: 'Science Paper 1 · 2 hrs',
      shortLabel: 'Physics',
      durationHours: 2,
      iso: '2027-03-08T10:15:00+05:30'
    },
    {
      id: 'chemistry',
      title: 'Chemistry',
      detail: 'Science Paper 2 · 2 hrs',
      shortLabel: 'Chemistry',
      durationHours: 2,
      iso: '2027-03-12T10:15:00+05:30'
    },
    {
      id: 'biology',
      title: 'Biology',
      detail: 'Science Paper 3 · 2 hrs',
      shortLabel: 'Biology',
      durationHours: 2,
      iso: '2027-03-15T10:15:00+05:30'
    },
    {
      id: 'computer_apps',
      title: 'Computer Applications / Group III Sec A',
      detail: '2 hrs',
      shortLabel: 'Computer Applications',
      durationHours: 2,
      iso: '2027-03-17T10:15:00+05:30'
    },
    {
      id: 'second_languages',
      title: 'Second Languages',
      detail: 'Kannada, Bengali, Gujarati, etc. · 3 hrs',
      shortLabel: 'Second Languages',
      durationHours: 3,
      iso: '2027-03-19T10:15:00+05:30'
    },
    {
      id: 'evs',
      title: 'Environmental Science',
      detail: '2 hrs',
      shortLabel: 'Environmental Science',
      durationHours: 2,
      iso: '2027-03-25T10:15:00+05:30'
    },
    {
      id: 'commercial_studies',
      title: 'Commercial Studies',
      detail: '2 hrs',
      shortLabel: 'Commercial Studies',
      durationHours: 2,
      iso: '2027-03-29T10:15:00+05:30'
    },
    {
      id: 'economics',
      title: 'Economics / Group II Electives',
      detail: '2 hrs',
      shortLabel: 'Economics (Grp II)',
      durationHours: 2,
      iso: '2027-03-31T10:15:00+05:30'
    }
  ].map((entry, index) => {
    const startMs = Date.parse(entry.iso);
    return {
      ...entry,
      order: index + 1,
      startMs,
      endMs: startMs + entry.durationHours * 3600 * 1000
    };
  });

  const istDateFormatter = (function () {
    try {
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata',
        weekday: 'short',
        day: '2-digit',
        month: 'short',
        year: 'numeric'
      });
    } catch (_) {
      return null;
    }
  })();

  const istShortDateFormatter = (function () {
    try {
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Kolkata',
        weekday: 'short',
        day: '2-digit',
        month: 'short'
      });
    } catch (_) {
      return null;
    }
  })();

  function formatExamDateIst(startMs, includeTime = true) {
    const d = new Date(startMs);
    let datePart = '';
    if (istDateFormatter) {
      // e.g. "Mon, 15 Feb 2027"
      datePart = istDateFormatter.format(d);
    } else {
      datePart = d.toUTCString().slice(0, 16);
    }
    return includeTime ? `${datePart} · 10:15 AM IST` : datePart;
  }

  function formatShortDateIst(startMs) {
    const d = new Date(startMs);
    if (istShortDateFormatter) return istShortDateFormatter.format(d);
    return d.toUTCString().slice(0, 11);
  }

  function pad2(n) {
    const v = Math.max(0, Math.floor(Number(n) || 0));
    return v < 10 ? `0${v}` : String(v);
  }

  function splitRemainingMs(diffMs) {
    const clamped = Math.max(0, Math.floor(Number(diffMs) || 0));
    const totalSec = Math.floor(clamped / 1000);
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    return {
      totalMs: clamped,
      days,
      hours,
      minutes,
      seconds,
      daysText: days >= 100 ? String(days) : pad2(days),
      hoursText: pad2(hours),
      minutesText: pad2(minutes),
      secondsText: pad2(seconds)
    };
  }

  /**
   * Computes calendar day difference in IST (+05:30) for clean Date Sheet pills ("Today", "Tomorrow", "In 44d").
   */
  function getIstDayDelta(targetMs, nowMs) {
    const IST_OFFSET_MS = 5.5 * 3600 * 1000;
    const dayIndexTarget = Math.floor((targetMs + IST_OFFSET_MS) / 86400000);
    const dayIndexNow = Math.floor((nowMs + IST_OFFSET_MS) / 86400000);
    return dayIndexTarget - dayIndexNow;
  }

  /**
   * Pure countdown state resolver for any timestamp & target preference ('next' or exam id).
   */
  function resolveCountdownSnapshot(nowMs = Date.now(), targetKey = 'next') {
    const firstExam = ICSE_2027_TIMETABLE[0];
    const lastExam = ICSE_2027_TIMETABLE[ICSE_2027_TIMETABLE.length - 1];
    const nextUpcoming = ICSE_2027_TIMETABLE.find(p => p.startMs > nowMs) || null;
    const completedCount = ICSE_2027_TIMETABLE.filter(p => nowMs >= p.startMs).length;
    const allExamsFinished = nowMs >= lastExam.endMs;

    const pinnedPaper = targetKey && targetKey !== 'next'
      ? (ICSE_2027_TIMETABLE.find(p => p.id === targetKey) || null)
      : null;

    const effectiveMode = pinnedPaper ? pinnedPaper.id : 'next';
    const activePaper = pinnedPaper || nextUpcoming || lastExam;

    if (effectiveMode === 'next' && !nextUpcoming) {
      return {
        mode: 'next',
        isAllComplete: true,
        isPinnedPast: false,
        paper: lastExam,
        nextUpcomingId: null,
        completedCount: ICSE_2027_TIMETABLE.length,
        totalPapers: ICSE_2027_TIMETABLE.length,
        remaining: splitRemainingMs(0),
        sprintPercent: 100,
        statusLabel: allExamsFinished ? 'ICSE 2027 Complete' : 'Final Paper Underway'
      };
    }

    const diffMs = Math.max(0, activePaper.startMs - nowMs);
    const isPinnedPast = Boolean(pinnedPaper && nowMs >= pinnedPaper.startMs);

    // Smooth sprint progress toward the target paper from Nov 1, 2026 baseline
    const totalWindow = Math.max(86400000, activePaper.startMs - SPRINT_BASELINE_MS);
    const elapsedWindow = Math.max(0, nowMs - SPRINT_BASELINE_MS);
    const rawPct = isPinnedPast ? 100 : Math.round((elapsedWindow / totalWindow) * 100);
    const sprintPercent = isPinnedPast
      ? 100
      : Math.max(4, Math.min(99, rawPct));

    let statusLabel = '';
    if (isPinnedPast) {
      statusLabel = nowMs < activePaper.endMs ? 'Paper in Progress' : 'Paper Completed';
    } else if (nowMs < firstExam.startMs) {
      statusLabel = effectiveMode === 'next'
        ? `Next Paper · Paper ${activePaper.order} of ${ICSE_2027_TIMETABLE.length}`
        : `Pinned · Paper ${activePaper.order} of ${ICSE_2027_TIMETABLE.length}`;
    } else {
      statusLabel = `${completedCount}/${ICSE_2027_TIMETABLE.length} Papers Started`;
    }

    return {
      mode: effectiveMode,
      isAllComplete: false,
      isPinnedPast,
      paper: activePaper,
      nextUpcomingId: nextUpcoming ? nextUpcoming.id : null,
      completedCount,
      totalPapers: ICSE_2027_TIMETABLE.length,
      remaining: splitRemainingMs(diffMs),
      sprintPercent,
      statusLabel
    };
  }

  function loadTargetPreference() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (!saved || saved === 'next') return 'next';
      return ICSE_2027_TIMETABLE.some(p => p.id === saved) ? saved : 'next';
    } catch (_) {
      return 'next';
    }
  }

  function saveTargetPreference(targetKey) {
    const clean = (targetKey && targetKey !== 'next' && ICSE_2027_TIMETABLE.some(p => p.id === targetKey))
      ? targetKey
      : 'next';
    try {
      localStorage.setItem(STORAGE_KEY, clean);
    } catch (_) {}
    return clean;
  }

  // Runtime DOM instances
  let activeTargetKey = 'next';
  let mountedViews = [];
  let tickerId = null;
  let datesheetModalEl = null;
  let datesheetListEl = null;
  let initialized = false;

  function buildTargetSelectElement(compact) {
    const sel = document.createElement('select');
    sel.className = compact
      ? 'obs-countdown-select obs-countdown-select--compact'
      : 'obs-countdown-select';
    sel.setAttribute('aria-label', 'Select ICSE 2027 target exam paper');

    const autoOpt = document.createElement('option');
    autoOpt.value = 'next';
    autoOpt.textContent = 'Next Paper (Auto)';
    sel.appendChild(autoOpt);

    ICSE_2027_TIMETABLE.forEach(paper => {
      const opt = document.createElement('option');
      opt.value = paper.id;
      opt.textContent = `${formatShortDateIst(paper.startMs).replace(/^[A-Za-z]+,\s*/, '')} · ${paper.shortLabel}`;
      sel.appendChild(opt);
    });

    sel.value = activeTargetKey;
    sel.addEventListener('change', () => {
      setTargetPaper(sel.value);
    });
    return sel;
  }

  function createHeroCardDom(container) {
    container.innerHTML = '';

    const card = document.createElement('div');
    card.className = 'obs-countdown-card';

    // Top row: Eyebrow status + Controls (Subject Switcher + Date Sheet button)
    const topBar = document.createElement('div');
    topBar.className = 'obs-countdown-top';

    const eyebrowGroup = document.createElement('div');
    eyebrowGroup.className = 'obs-countdown-eyebrow-wrap';

    const dot = document.createElement('span');
    dot.className = 'obs-countdown-dot';
    dot.setAttribute('aria-hidden', 'true');

    const eyebrowText = document.createElement('span');
    eyebrowText.className = 'obs-countdown-eyebrow';
    eyebrowText.textContent = 'ICSE 2027 Board Schedule';

    eyebrowGroup.appendChild(dot);
    eyebrowGroup.appendChild(eyebrowText);

    const controls = document.createElement('div');
    controls.className = 'obs-countdown-controls';

    const selectEl = buildTargetSelectElement(false);

    const sheetBtn = document.createElement('button');
    sheetBtn.type = 'button';
    sheetBtn.className = 'obs-countdown-sheet-btn lg-spring';
    sheetBtn.textContent = '2027 Date Sheet';
    sheetBtn.addEventListener('click', openDatesheetModal);

    controls.appendChild(selectEl);
    controls.appendChild(sheetBtn);

    topBar.appendChild(eyebrowGroup);
    topBar.appendChild(controls);

    // Target paper title & IST schedule line
    const subjectBlock = document.createElement('div');
    subjectBlock.className = 'obs-countdown-subject-row';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'min-w-0';

    const paperTitleEl = document.createElement('div');
    paperTitleEl.className = 'obs-countdown-paper-title';

    const paperMetaEl = document.createElement('div');
    paperMetaEl.className = 'obs-countdown-paper-meta tabular-nums';

    titleWrap.appendChild(paperTitleEl);
    titleWrap.appendChild(paperMetaEl);

    const resetPinBtn = document.createElement('button');
    resetPinBtn.type = 'button';
    resetPinBtn.className = 'hidden obs-countdown-unpin-btn lg-spring';
    resetPinBtn.textContent = 'Auto Next';
    resetPinBtn.addEventListener('click', () => setTargetPaper('next'));

    subjectBlock.appendChild(titleWrap);
    subjectBlock.appendChild(resetPinBtn);

    // 4 Minimal Glass-Ink Digit Tiles (DAYS : HRS : MIN : SEC)
    const gridWrap = document.createElement('div');
    gridWrap.className = 'obs-countdown-tiles';
    gridWrap.setAttribute('role', 'timer');
    gridWrap.setAttribute('aria-live', 'off');

    const unitDefs = [
      { key: 'days', label: 'DAYS' },
      { key: 'hours', label: 'HRS' },
      { key: 'minutes', label: 'MIN' },
      { key: 'seconds', label: 'SEC' }
    ];
    const valueEls = {};

    unitDefs.forEach((u, idx) => {
      const tile = document.createElement('div');
      tile.className = 'obs-countdown-tile';

      const val = document.createElement('span');
      val.className = 'obs-countdown-digit tabular-nums';
      val.textContent = '00';

      const lbl = document.createElement('span');
      lbl.className = 'obs-countdown-unit';
      lbl.textContent = u.label;

      tile.appendChild(val);
      tile.appendChild(lbl);
      gridWrap.appendChild(tile);
      valueEls[u.key] = val;

      if (idx < unitDefs.length - 1) {
        const sep = document.createElement('span');
        sep.className = 'obs-countdown-colon';
        sep.setAttribute('aria-hidden', 'true');
        sep.textContent = ':';
        gridWrap.appendChild(sep);
      }
    });

    const completeBanner = document.createElement('div');
    completeBanner.className = 'hidden obs-countdown-complete';
    completeBanner.textContent = 'ICSE 2027 Examinations Complete — Wishing every student strong results.';

    // Sleek hairline sprint progress bar
    const footerWrap = document.createElement('div');
    footerWrap.className = 'obs-countdown-sprint-wrap';

    const track = document.createElement('div');
    track.className = 'obs-countdown-sprint-track';
    const fill = document.createElement('div');
    fill.className = 'obs-countdown-sprint-fill';
    track.appendChild(fill);

    const footerMeta = document.createElement('div');
    footerMeta.className = 'obs-countdown-sprint-meta tabular-nums';
    const statusTextEl = document.createElement('span');
    const pctTextEl = document.createElement('span');
    footerMeta.appendChild(statusTextEl);
    footerMeta.appendChild(pctTextEl);

    footerWrap.appendChild(track);
    footerWrap.appendChild(footerMeta);

    card.appendChild(topBar);
    card.appendChild(subjectBlock);
    card.appendChild(gridWrap);
    card.appendChild(completeBanner);
    card.appendChild(footerWrap);
    container.appendChild(card);

    return {
      kind: 'hero',
      selectEl,
      paperTitleEl,
      paperMetaEl,
      resetPinBtn,
      gridWrap,
      completeBanner,
      valueEls,
      fill,
      statusTextEl,
      pctTextEl
    };
  }

  function createStripDom(container) {
    container.innerHTML = '';

    const strip = document.createElement('div');
    strip.className = 'obs-countdown-strip';

    const left = document.createElement('div');
    left.className = 'obs-countdown-strip-left min-w-0';

    const dot = document.createElement('span');
    dot.className = 'obs-countdown-dot shrink-0';
    dot.setAttribute('aria-hidden', 'true');

    const labelWrap = document.createElement('div');
    labelWrap.className = 'min-w-0 flex flex-wrap items-center gap-x-2 gap-y-0.5';

    const paperTitleEl = document.createElement('span');
    paperTitleEl.className = 'text-xs font-bold text-[#f4f5f4] truncate';

    const paperMetaEl = document.createElement('span');
    paperMetaEl.className = 'text-[11px] font-mono tabular-nums text-[#6d7572] truncate';

    labelWrap.appendChild(paperTitleEl);
    labelWrap.appendChild(paperMetaEl);
    left.appendChild(dot);
    left.appendChild(labelWrap);

    const right = document.createElement('div');
    right.className = 'obs-countdown-strip-right';

    const pillTimer = document.createElement('div');
    pillTimer.className = 'obs-countdown-strip-digits tabular-nums';

    const selectEl = buildTargetSelectElement(true);

    const sheetBtn = document.createElement('button');
    sheetBtn.type = 'button';
    sheetBtn.className = 'obs-countdown-sheet-btn obs-countdown-sheet-btn--compact lg-spring';
    sheetBtn.textContent = 'Date Sheet';
    sheetBtn.addEventListener('click', openDatesheetModal);

    right.appendChild(pillTimer);
    right.appendChild(selectEl);
    right.appendChild(sheetBtn);

    strip.appendChild(left);
    strip.appendChild(right);
    container.appendChild(strip);

    return {
      kind: 'strip',
      selectEl,
      paperTitleEl,
      paperMetaEl,
      pillTimer
    };
  }

  function ensureDatesheetModal() {
    if (datesheetModalEl || typeof document === 'undefined') return;

    const backdrop = document.createElement('div');
    backdrop.id = 'podhaDatesheetModal';
    backdrop.className = 'hidden fixed inset-0 z-[105] lg-modal-backdrop flex items-center justify-center p-3 sm:p-4';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-labelledby', 'podhaDatesheetModalTitle');

    const shell = document.createElement('div');
    shell.className = 'w-full max-w-2xl lg-modal-shell flex flex-col max-h-[88dvh] overflow-hidden';

    const header = document.createElement('div');
    header.className = 'px-4 sm:px-5 py-3.5 border-b border-white/10 flex items-center justify-between gap-3 shrink-0';

    const titleWrap = document.createElement('div');
    titleWrap.className = 'min-w-0';

    const title = document.createElement('h2');
    title.id = 'podhaDatesheetModalTitle';
    title.className = 'text-sm sm:text-base font-bold text-[#f4f5f4] tracking-tight';
    title.textContent = 'ICSE 2027 Official Examination Timetable';

    const sub = document.createElement('p');
    sub.className = 'text-[11px] font-mono text-[#6d7572] mt-0.5';
    sub.textContent = 'CISCE Class X · All papers begin at 10:15 AM IST · Tap any paper to pin countdown';

    titleWrap.appendChild(title);
    titleWrap.appendChild(sub);

    const headerActions = document.createElement('div');
    headerActions.className = 'flex items-center gap-1.5 shrink-0';

    const autoBtn = document.createElement('button');
    autoBtn.type = 'button';
    autoBtn.className = 'px-2.5 min-h-[34px] rounded-xl btn-ink-secondary text-[11px] font-semibold lg-spring';
    autoBtn.textContent = 'Auto Next';
    autoBtn.addEventListener('click', () => {
      setTargetPaper('next');
      renderDatesheetRows();
    });

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'w-9 h-9 rounded-xl btn-ink-secondary flex items-center justify-center lg-spring';
    closeBtn.setAttribute('aria-label', 'Close 2027 Date Sheet');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', closeDatesheetModal);

    headerActions.appendChild(autoBtn);
    headerActions.appendChild(closeBtn);
    header.appendChild(titleWrap);
    header.appendChild(headerActions);

    const body = document.createElement('div');
    body.className = 'flex-1 min-h-0 overflow-y-auto p-3.5 sm:p-4 space-y-2 custom-scrollbar';
    datesheetListEl = body;

    shell.appendChild(header);
    shell.appendChild(body);
    backdrop.appendChild(shell);

    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeDatesheetModal();
    });

    document.body.appendChild(backdrop);
    datesheetModalEl = backdrop;
  }

  function renderDatesheetRows() {
    if (!datesheetListEl) return;
    const nowMs = Date.now();
    const snap = resolveCountdownSnapshot(nowMs, activeTargetKey);
    datesheetListEl.innerHTML = '';

    ICSE_2027_TIMETABLE.forEach(paper => {
      const isPast = nowMs >= paper.endMs;
      const isUnderway = nowMs >= paper.startMs && nowMs < paper.endMs;
      const isNext = snap.nextUpcomingId === paper.id;
      const isPinned = activeTargetKey === paper.id;

      const row = document.createElement('div');
      row.className = 'obs-datesheet-row lg-spring';
      if (isPast) row.classList.add('is-past');
      if (isNext) row.classList.add('is-next');
      if (isPinned) row.classList.add('is-pinned');

      const left = document.createElement('div');
      left.className = 'min-w-0 flex-1';

      const topLine = document.createElement('div');
      topLine.className = 'flex flex-wrap items-center gap-2';

      const dateBadge = document.createElement('span');
      dateBadge.className = 'text-[11px] font-mono tabular-nums text-[#a1a7a5]';
      dateBadge.textContent = formatShortDateIst(paper.startMs);

      const nameEl = document.createElement('span');
      nameEl.className = 'text-xs sm:text-sm font-bold text-[#f4f5f4]';
      nameEl.textContent = paper.title;

      topLine.appendChild(dateBadge);
      topLine.appendChild(nameEl);

      if (isNext) {
        const nextTag = document.createElement('span');
        nextTag.className = 'px-2 py-0.5 rounded-full bg-[#14b8a6]/18 border border-[#14b8a6]/40 text-[#5eead4] text-[10px] font-mono font-semibold';
        nextTag.textContent = 'NEXT';
        topLine.appendChild(nextTag);
      }

      const detailLine = document.createElement('div');
      detailLine.className = 'text-[11px] text-[#6d7572] mt-0.5';
      detailLine.textContent = `${paper.detail} · 10:15 AM IST`;

      left.appendChild(topLine);
      left.appendChild(detailLine);

      const right = document.createElement('div');
      right.className = 'flex items-center gap-2 shrink-0';

      const dayPill = document.createElement('span');
      dayPill.className = 'obs-datesheet-pill tabular-nums';
      if (isPast) {
        dayPill.textContent = 'Completed';
      } else if (isUnderway) {
        dayPill.classList.add('is-active');
        dayPill.textContent = 'In Progress';
      } else {
        const dayDelta = getIstDayDelta(paper.startMs, nowMs);
        if (dayDelta <= 0) {
          dayPill.classList.add('is-active');
          dayPill.textContent = 'Today';
        } else if (dayDelta === 1) {
          dayPill.classList.add('is-active');
          dayPill.textContent = 'Tomorrow';
        } else {
          dayPill.textContent = `${dayDelta}d left`;
        }
      }

      const pinBtn = document.createElement('button');
      pinBtn.type = 'button';
      pinBtn.className = isPinned
        ? 'px-2.5 min-h-[30px] rounded-lg btn-ink-primary text-[11px] font-semibold'
        : 'px-2.5 min-h-[30px] rounded-lg btn-ink-secondary text-[11px] font-semibold';
      pinBtn.textContent = isPinned ? 'Pinned' : 'Pin';
      pinBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        setTargetPaper(isPinned ? 'next' : paper.id);
        renderDatesheetRows();
      });

      right.appendChild(dayPill);
      right.appendChild(pinBtn);

      row.appendChild(left);
      row.appendChild(right);
      row.addEventListener('click', () => {
        setTargetPaper(paper.id);
        renderDatesheetRows();
      });

      datesheetListEl.appendChild(row);
    });
  }

  function openDatesheetModal() {
    ensureDatesheetModal();
    if (!datesheetModalEl) return;
    renderDatesheetRows();
    datesheetModalEl.classList.remove('hidden');
  }

  function closeDatesheetModal() {
    if (!datesheetModalEl) return;
    datesheetModalEl.classList.add('hidden');
  }

  function updateMountedViews() {
    if (mountedViews.length === 0) return;
    const snap = resolveCountdownSnapshot(Date.now(), activeTargetKey);

    mountedViews.forEach(view => {
      if (view.selectEl && view.selectEl.value !== snap.mode) {
        view.selectEl.value = snap.mode;
      }

      if (view.kind === 'hero') {
        if (snap.isAllComplete) {
          view.paperTitleEl.textContent = 'ICSE 2027 Complete';
          view.paperMetaEl.textContent = '15 Feb – 31 Mar 2027 · All 15 scheduled papers concluded';
          view.gridWrap.classList.add('hidden');
          view.completeBanner.classList.remove('hidden');
        } else {
          view.paperTitleEl.textContent = snap.paper.title;
          view.paperMetaEl.textContent = `${snap.paper.detail} · ${formatExamDateIst(snap.paper.startMs, true)}`;
          view.gridWrap.classList.remove('hidden');
          view.completeBanner.classList.add('hidden');
          view.valueEls.days.textContent = snap.remaining.daysText;
          view.valueEls.hours.textContent = snap.remaining.hoursText;
          view.valueEls.minutes.textContent = snap.remaining.minutesText;
          view.valueEls.seconds.textContent = snap.remaining.secondsText;
        }

        view.resetPinBtn.classList.toggle('hidden', snap.mode === 'next');
        view.fill.style.width = `${snap.sprintPercent}%`;
        view.statusTextEl.textContent = snap.statusLabel;
        view.pctTextEl.textContent = snap.isAllComplete
          ? '15 / 15 Papers'
          : (snap.isPinnedPast ? '100% · Concluded' : `Sprint ${snap.sprintPercent}%`);
      } else if (view.kind === 'strip') {
        if (snap.isAllComplete) {
          view.paperTitleEl.textContent = 'ICSE 2027 Complete';
          view.paperMetaEl.textContent = 'All board papers concluded';
          view.pillTimer.textContent = 'Done';
        } else {
          view.paperTitleEl.textContent = snap.paper.shortLabel;
          view.paperMetaEl.textContent = formatExamDateIst(snap.paper.startMs, false);
          view.pillTimer.textContent = snap.isPinnedPast
            ? snap.statusLabel
            : `${snap.remaining.daysText}d : ${snap.remaining.hoursText}h : ${snap.remaining.minutesText}m : ${snap.remaining.secondsText}s`;
        }
      }
    });
  }

  function startTicker() {
    if (tickerId || mountedViews.length === 0) return;
    if (typeof document !== 'undefined' && document.hidden) return;
    tickerId = setInterval(updateMountedViews, 1000);
  }

  function stopTicker() {
    if (tickerId) {
      clearInterval(tickerId);
      tickerId = null;
    }
  }

  function setTargetPaper(targetKey) {
    activeTargetKey = saveTargetPreference(targetKey);
    updateMountedViews();
  }

  function init() {
    if (typeof document === 'undefined') return;
    activeTargetKey = loadTargetPreference();

    const mounts = document.querySelectorAll('[data-countdown-mount]');
    mountedViews = [];
    mounts.forEach(el => {
      const mode = el.getAttribute('data-countdown-mount');
      if (mode === 'strip') {
        mountedViews.push(createStripDom(el));
      } else {
        mountedViews.push(createHeroDomSafe(el));
      }
    });

    // Also wire any standalone [data-open-datesheet] trigger buttons
    document.querySelectorAll('[data-open-datesheet]').forEach(btn => {
      btn.addEventListener('click', openDatesheetModal);
    });

    if (!initialized) {
      initialized = true;
      document.addEventListener('visibilitychange', () => {
        if (document.hidden) {
          stopTicker();
        } else if (mountedViews.length > 0) {
          updateMountedViews();
          startTicker();
        }
      });

      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && datesheetModalEl && !datesheetModalEl.classList.contains('hidden')) {
          closeDatesheetModal();
        }
      });
    }

    if (mountedViews.length > 0) {
      updateMountedViews();
      startTicker();
    }
  }

  function createHeroDomSafe(el) {
    return createHeroCardDom(el);
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }

  const PodhaCountdown = {
    STORAGE_KEY,
    ICSE_2027_TIMETABLE,
    splitRemainingMs,
    resolveCountdownSnapshot,
    formatExamDateIst,
    init,
    openDatesheetModal,
    closeDatesheetModal,
    setTargetPaper
  };

  global.PodhaCountdown = PodhaCountdown;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = PodhaCountdown;
  }
})(typeof window !== 'undefined' ? window : globalThis);
