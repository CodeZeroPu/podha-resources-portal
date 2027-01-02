/**
 * PoDha ICSE — Shared Core Module (window.PodhaCore)
 * Handles:
 *  - Public /api/config & Supabase PKCE Auth lifecycle (with safe same-origin return path)
 *  - Shared UI preferences (podha_ui_prefs_v1: reduceGlass, density, chatDefaultDesktop)
 *  - Shared header, account dropdown & mobile bottom pill dock state
 *  - Shared Catalog & ICSE 2026-27 Syllabus loading
 *  - Shared Bookmarks, Recents, Prep Progress, CISCE Best-of-5 Math & Daily Goals + debounced Supabase sync
 *  - Strict JSON Backup Export & Validated Import (<= 512 KB, allowlisted keys)
 */
(function (global) {
  'use strict';

  const STORAGE_KEYS = {
    BOOKMARKS: 'podha_bookmarked_pdfs',
    RECENT: 'podha_recent_pdfs',
    PREP_PROGRESS: 'podha_prep_progress_v1',
    PREP_SETTINGS: 'podha_prep_settings_v1',
    DAILY_GOALS: 'podha_daily_goals_v1',
    CHAT_SIDEBAR: 'podha_chat_sidebar_pref',
    UI_PREFS: 'podha_ui_prefs_v1'
  };

  const AUTH_RETURN_SESSION_KEY = 'podha_auth_return_to';
  const PREP_STAGE_WEIGHTS = { theory: 0.35, practice: 0.25, pyq: 0.25, revision: 0.15 };

  const SUBJECT_DIRECTORY = [
    { key: 'Top Schools Prelims', label: 'Top School Prelims' },
    { key: 'Physics', label: 'Physics' },
    { key: 'Chemistry', label: 'Chemistry' },
    { key: 'Mathematics', label: 'Mathematics' },
    { key: 'Biology', label: 'Biology' },
    { key: 'English', label: 'English' },
    { key: 'History & Civics', label: 'History & Civics' },
    { key: 'Geography', label: 'Geography' },
    { key: 'Computer Applications', label: 'Computer Apps' },
    { key: 'Robotics & AI', label: 'Robotics & AI' },
    { key: 'All Books', label: 'All Books' }
  ];

  const DEFAULT_PREP_SETTINGS = {
    internalMarks: 18,
    includeSecondLang: true,
    electiveName: 'Computer Applications',
    targetPercent: 90,
    schoolNote: ''
  };

  const DEFAULT_UI_PREFS = {
    reduceGlass: false,
    density: 'comfortable',
    chatDefaultDesktop: 'collapsed'
  };

  const API_BASE = (function () {
    if (typeof document !== 'undefined') {
      const meta = document.querySelector('meta[name="podha-api-origin"]');
      const configured = meta && meta.content ? meta.content.trim().replace(/\/+$/, '') : '';
      if (configured) return configured;
    }
    if (typeof window !== 'undefined' && window.location && window.location.protocol && window.location.protocol.startsWith('http')) {
      return window.location.origin;
    }
    return '';
  })();

  const FETCH_CREDENTIALS = (typeof window !== 'undefined' && API_BASE && API_BASE !== window.location.origin)
    ? 'include'
    : 'same-origin';

  const state = {
    publicConfig: {
      telegramChannelLink: null,
      supabaseEnabled: false,
      supabaseUrl: null,
      supabasePublishableKey: null
    },
    supabase: null,
    user: null,
    profile: null,
    catalogFiles: null,
    catalogPromise: null,
    syllabus: null,
    syllabusPromise: null,
    bookmarkedIds: new Set(),
    cloudBookmarks: [],
    recents: [],
    cloudRecents: [],
    prepProgress: {},
    prepSettings: { ...DEFAULT_PREP_SETTINGS },
    dailyGoalsByDate: {},
    uiPrefs: { ...DEFAULT_UI_PREFS },
    syncStatus: 'Saved locally',
    authListeners: new Set(),
    dataListeners: new Set(),
    prepSyncTimer: null,
    goalsSyncTimers: new Map(),
    mergedUserId: null,
    toastTimer: null
  };

  // --------------------------------------------------------------------------
  // 1. SAFE UTILITIES & FORMATTERS
  // --------------------------------------------------------------------------
  function escapeHtml(text) {
    if (text === null || text === undefined) return '';
    return String(text)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  function isValidHttpsUrl(url) {
    return typeof url === 'string' && /^https:\/\/[^\s]+$/i.test(url.trim());
  }

  function getDateOffsetKey(daysOffset = 0) {
    const d = new Date();
    d.setDate(d.getDate() + daysOffset);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  function formatRelativeTime(ts) {
    const ms = typeof ts === 'number' ? ts : new Date(ts).getTime();
    if (!Number.isFinite(ms)) return 'Recently';
    const diffSec = Math.max(1, Math.floor((Date.now() - ms) / 1000));
    if (diffSec < 60) return 'Just now';
    const mins = Math.floor(diffSec / 60);
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    return `${days}d ago`;
  }

  function getDisplayInitials(name) {
    const clean = String(name || 'S').trim();
    const parts = clean.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
    return clean.slice(0, 2).toUpperCase() || 'S';
  }

  function applyAvatarElement(imgEl, initialsEl, avatarUrl, displayName) {
    if (initialsEl) initialsEl.textContent = getDisplayInitials(displayName);
    if (!imgEl) return;
    if (isValidHttpsUrl(avatarUrl)) {
      imgEl.onload = () => {
        imgEl.classList.remove('hidden');
        if (initialsEl) initialsEl.classList.add('hidden');
      };
      imgEl.onerror = () => {
        imgEl.classList.add('hidden');
        if (initialsEl) initialsEl.classList.remove('hidden');
      };
      imgEl.src = avatarUrl.trim();
      imgEl.alt = String(displayName || 'Student avatar');
    } else {
      imgEl.removeAttribute('src');
      imgEl.classList.add('hidden');
      if (initialsEl) initialsEl.classList.remove('hidden');
    }
  }

  function showToast(message, tone = 'navy', linkObj = null) {
    if (typeof document === 'undefined') return;
    const toast = document.getElementById('portalToast');
    const msg = document.getElementById('portalToastMsg');
    const dot = document.getElementById('portalToastDot');
    const linkEl = document.getElementById('portalToastLink');
    if (!toast || !msg) return;

    msg.textContent = String(message || '');
    if (dot) {
      dot.className = 'w-2 h-2 rounded-full shrink-0 ' + (
        tone === 'amber' ? 'bg-amber-400'
          : tone === 'emerald' ? 'bg-[#14b8a6]'
            : tone === 'rose' ? 'bg-rose-400'
              : 'bg-[#f4f5f4]'
      );
    }
    if (linkEl) {
      if (linkObj && linkObj.href && linkObj.label) {
        linkEl.href = linkObj.href;
        linkEl.textContent = String(linkObj.label);
        linkEl.classList.remove('hidden');
        toast.classList.remove('pointer-events-none');
      } else {
        linkEl.classList.add('hidden');
        linkEl.textContent = '';
        toast.classList.add('pointer-events-none');
      }
    }

    toast.classList.remove('hidden', 'opacity-0', 'translate-y-2');
    toast.classList.add('opacity-100', 'translate-y-0');

    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      toast.classList.add('hidden', 'opacity-0', 'translate-y-2', 'pointer-events-none');
      toast.classList.remove('opacity-100', 'translate-y-0');
    }, linkObj ? 3600 : 2400);
  }

  // --------------------------------------------------------------------------
  // 2. UI PREFERENCES (Reduce Glass, Density, Chat Default)
  // --------------------------------------------------------------------------
  function loadUiPrefs() {
    try {
      const raw = JSON.parse(localStorage.getItem(STORAGE_KEYS.UI_PREFS) || '{}');
      if (raw && typeof raw === 'object') {
        state.uiPrefs = {
          reduceGlass: Boolean(raw.reduceGlass),
          density: raw.density === 'compact' ? 'compact' : 'comfortable',
          chatDefaultDesktop: ['collapsed', 'expanded'].includes(raw.chatDefaultDesktop)
            ? raw.chatDefaultDesktop
            : 'collapsed'
        };
      }
    } catch (_) {
      state.uiPrefs = { ...DEFAULT_UI_PREFS };
    }
    applyUiPrefs();
    return state.uiPrefs;
  }

  function applyUiPrefs() {
    if (typeof document === 'undefined' || !document.documentElement) return;
    document.documentElement.classList.toggle('reduce-glass', Boolean(state.uiPrefs.reduceGlass));
    document.documentElement.classList.toggle('density-compact', state.uiPrefs.density === 'compact');
  }

  function saveUiPrefs(partial) {
    state.uiPrefs = {
      ...state.uiPrefs,
      ...partial
    };
    state.uiPrefs.reduceGlass = Boolean(state.uiPrefs.reduceGlass);
    state.uiPrefs.density = state.uiPrefs.density === 'compact' ? 'compact' : 'comfortable';
    if (!['collapsed', 'expanded'].includes(state.uiPrefs.chatDefaultDesktop)) {
      state.uiPrefs.chatDefaultDesktop = 'collapsed';
    }
    try {
      localStorage.setItem(STORAGE_KEYS.UI_PREFS, JSON.stringify(state.uiPrefs));
    } catch (_) {}
    applyUiPrefs();
    notifyDataChange('uiPrefs');
    return state.uiPrefs;
  }

  // --------------------------------------------------------------------------
  // 3. LOCAL STATE LOADERS & PERSISTENCE (Bookmarks, Recents, Prep, Goals)
  // --------------------------------------------------------------------------
  function clampStagePercent(val) {
    const n = Number(val);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(100, Math.round(n)));
  }

  function normalizeChapterProgress(entry) {
    if (!entry || typeof entry !== 'object') {
      return {
        status: 'not_started',
        theory: 0,
        practice: 0,
        pyq: 0,
        revision: 0,
        timesRevised: 0,
        updatedAt: 0
      };
    }
    const allowed = ['not_started', 'in_progress', 'doubtful', 'revision', 'completed'];
    return {
      status: allowed.includes(entry.status) ? entry.status : 'not_started',
      theory: clampStagePercent(entry.theory),
      practice: clampStagePercent(entry.practice),
      pyq: clampStagePercent(entry.pyq),
      revision: clampStagePercent(entry.revision),
      timesRevised: Math.max(0, Math.min(99, parseInt(entry.timesRevised, 10) || 0)),
      updatedAt: Number(entry.updatedAt) || 0
    };
  }

  function normalizePrepSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      internalMarks: Math.max(14, Math.min(20, Number(src.internalMarks ?? 18) || 18)),
      includeSecondLang: src.includeSecondLang !== undefined ? Boolean(src.includeSecondLang) : true,
      electiveName: String(src.electiveName || 'Computer Applications').trim().slice(0, 40) || 'Computer Applications',
      targetPercent: Math.max(50, Math.min(99, Number(src.targetPercent ?? 90) || 90)),
      schoolNote: String(src.schoolNote || '').trim().slice(0, 80)
    };
  }

  function loadAllLocalState() {
    loadUiPrefs();

    try {
      const bm = JSON.parse(localStorage.getItem(STORAGE_KEYS.BOOKMARKS) || '[]');
      state.bookmarkedIds = new Set(Array.isArray(bm) ? bm.filter(x => typeof x === 'string' && x.trim()) : []);
    } catch (_) {
      state.bookmarkedIds = new Set();
    }

    try {
      const rec = JSON.parse(localStorage.getItem(STORAGE_KEYS.RECENT) || '[]');
      state.recents = Array.isArray(rec)
        ? rec.filter(r => r && typeof r.fileId === 'string' && r.fileId.trim()).slice(0, 20)
        : [];
    } catch (_) {
      state.recents = [];
    }

    try {
      const prog = JSON.parse(localStorage.getItem(STORAGE_KEYS.PREP_PROGRESS) || '{}');
      state.prepProgress = (prog && typeof prog === 'object' && !Array.isArray(prog)) ? prog : {};
    } catch (_) {
      state.prepProgress = {};
    }

    try {
      const settings = JSON.parse(localStorage.getItem(STORAGE_KEYS.PREP_SETTINGS) || '{}');
      state.prepSettings = normalizePrepSettings(settings);
    } catch (_) {
      state.prepSettings = { ...DEFAULT_PREP_SETTINGS };
    }

    try {
      const goals = JSON.parse(localStorage.getItem(STORAGE_KEYS.DAILY_GOALS) || '{}');
      state.dailyGoalsByDate = (goals && typeof goals === 'object' && !Array.isArray(goals)) ? goals : {};
    } catch (_) {
      state.dailyGoalsByDate = {};
    }
  }

  function persistLocalBookmarks() {
    try {
      localStorage.setItem(STORAGE_KEYS.BOOKMARKS, JSON.stringify(Array.from(state.bookmarkedIds)));
    } catch (_) {}
  }

  function persistLocalRecents() {
    try {
      localStorage.setItem(STORAGE_KEYS.RECENT, JSON.stringify(state.recents));
    } catch (_) {}
  }

  function persistLocalPrep() {
    try {
      localStorage.setItem(STORAGE_KEYS.PREP_PROGRESS, JSON.stringify(state.prepProgress));
      localStorage.setItem(STORAGE_KEYS.PREP_SETTINGS, JSON.stringify(state.prepSettings));
    } catch (_) {}
  }

  function persistLocalGoals() {
    try {
      localStorage.setItem(STORAGE_KEYS.DAILY_GOALS, JSON.stringify(state.dailyGoalsByDate));
    } catch (_) {}
  }

  function onAuthChange(cb) {
    if (typeof cb === 'function') state.authListeners.add(cb);
    return () => state.authListeners.delete(cb);
  }

  function onDataChange(cb) {
    if (typeof cb === 'function') state.dataListeners.add(cb);
    return () => state.dataListeners.delete(cb);
  }

  function notifyAuthChange() {
    state.authListeners.forEach(cb => {
      try { cb({ user: state.user, profile: state.profile, supabase: state.supabase }); } catch (_) {}
    });
  }

  function notifyDataChange(kind) {
    state.dataListeners.forEach(cb => {
      try { cb(kind); } catch (_) {}
    });
  }

  function setSyncIndicator(label) {
    state.syncStatus = label;
    if (typeof document === 'undefined') return;
    document.querySelectorAll('[data-sync-indicator]').forEach(el => {
      el.textContent = label;
    });
  }

  // --------------------------------------------------------------------------
  // 4. SHARED MATH (PREP COMPLETION, CISCE BEST-OF-5, DAILY GOALS)
  // --------------------------------------------------------------------------
  function computeChapterCompletion(entry) {
    const p = normalizeChapterProgress(entry);
    return Math.round(
      p.theory * PREP_STAGE_WEIGHTS.theory +
      p.practice * PREP_STAGE_WEIGHTS.practice +
      p.pyq * PREP_STAGE_WEIGHTS.pyq +
      p.revision * PREP_STAGE_WEIGHTS.revision
    );
  }

  function computeChapterTheoryMastery(entry) {
    const p = normalizeChapterProgress(entry);
    const stagePct = computeChapterCompletion(p);
    if (p.status === 'completed') {
      return Math.max(0.88, Math.min(0.98, 0.94 * (0.5 + 0.5 * (stagePct / 100))));
    }
    if (p.status === 'revision') {
      const revBonus = Math.min(0.06, p.timesRevised * 0.02);
      const stageAdj = ((stagePct - 50) / 100) * 0.06;
      return Math.max(0.66, Math.min(0.84, 0.74 + revBonus + stageAdj));
    }
    if (p.status === 'doubtful') return 0.45;
    if (p.status === 'in_progress') return (stagePct / 100) * 0.85;
    return 0;
  }

  function computeCisceBestOf5Prediction(syllabus, progressMap, settings) {
    const safeSettings = normalizePrepSettings(settings);

    if (!syllabus || !Array.isArray(syllabus.subjects) || !Array.isArray(syllabus.groups)) {
      return {
        predictedPercentage: Number(safeSettings.internalMarks.toFixed(1)),
        overallSyllabusPercent: 0,
        doubtfulAndRevisionCount: 0,
        statusCounts: { completed: 0, in_progress: 0, revision: 0, doubtful: 0, not_started: 0 },
        totalChapters: 0,
        subjectScores: {},
        groups: [],
        boosters: []
      };
    }

    const subjectScores = {};
    const statusCounts = { completed: 0, in_progress: 0, revision: 0, doubtful: 0, not_started: 0 };
    let totalChapters = 0;
    let sumCompletion = 0;
    let doubtfulAndRevisionCount = 0;

    syllabus.subjects.forEach(subj => {
      const chapters = Array.isArray(subj.chapters) ? subj.chapters : [];
      let weightSum = 0;
      let masteryWeightedSum = 0;
      let subjCompletionSum = 0;
      let subjCompleted = 0;
      let subjWeak = 0;

      chapters.forEach(ch => {
        const entry = normalizeChapterProgress(progressMap && progressMap[ch.id]);
        const w = Math.max(1, Number(ch.weight) || 1);
        weightSum += w;
        masteryWeightedSum += computeChapterTheoryMastery(entry) * w;
        const pct = computeChapterCompletion(entry);
        subjCompletionSum += pct;
        sumCompletion += pct;
        totalChapters += 1;
        if (statusCounts[entry.status] !== undefined) statusCounts[entry.status] += 1;
        if (entry.status === 'completed') subjCompleted += 1;
        if (entry.status === 'doubtful' || entry.status === 'revision') {
          doubtfulAndRevisionCount += 1;
          subjWeak += 1;
        }
      });

      const avgMastery = weightSum > 0 ? (masteryWeightedSum / weightSum) : 0;
      const predictedScore = Math.min(100, Number((safeSettings.internalMarks + avgMastery * 80).toFixed(1)));
      const completionPct = chapters.length > 0 ? Math.round(subjCompletionSum / chapters.length) : 0;

      subjectScores[subj.subjectId] = {
        subjectId: subj.subjectId,
        name: subj.subjectId === 'computer' ? safeSettings.electiveName : subj.name,
        shortName: subj.subjectId === 'computer' ? safeSettings.electiveName : (subj.shortName || subj.name),
        predictedScore,
        completionPct,
        totalChapters: chapters.length,
        completedChapters: subjCompleted,
        weakChapters: subjWeak
      };
    });

    const activeGroups = syllabus.groups
      .filter(g => safeSettings.includeSecondLang || g.id !== 'second_lang')
      .map(g => {
        const memberIds = Array.isArray(g.subjectIds) ? g.subjectIds : [];
        const memberScores = memberIds.map(id => subjectScores[id]).filter(Boolean);
        const avgScore = memberScores.length > 0
          ? Number((memberScores.reduce((acc, s) => acc + s.predictedScore, 0) / memberScores.length).toFixed(1))
          : safeSettings.internalMarks;
        const avgCompletion = memberScores.length > 0
          ? Math.round(memberScores.reduce((acc, s) => acc + s.completionPct, 0) / memberScores.length)
          : 0;
        return {
          id: g.id,
          label: g.id === 'elective' ? safeSettings.electiveName : g.label,
          compulsory: Boolean(g.compulsory),
          subjectIds: memberIds,
          score: avgScore,
          completionPct: avgCompletion,
          counted: false,
          dropped: false
        };
      });

    const englishGroup = activeGroups.find(g => g.compulsory || g.id === 'english');
    const electives = activeGroups.filter(g => g !== englishGroup);
    const rankedElectives = electives.slice().sort((a, b) => b.score - a.score);

    if (englishGroup) englishGroup.counted = true;
    rankedElectives.forEach((g, idx) => {
      if (idx < 4) g.counted = true;
      else {
        g.counted = false;
        g.dropped = true;
      }
    });

    const countedGroups = activeGroups.filter(g => g.counted);
    const predictedPercentage = countedGroups.length > 0
      ? Number((countedGroups.reduce((acc, g) => acc + g.score, 0) / countedGroups.length).toFixed(1))
      : Number(safeSettings.internalMarks.toFixed(1));

    const countedSubjectIds = new Set();
    countedGroups.forEach(g => g.subjectIds.forEach(id => countedSubjectIds.add(id)));

    const boosters = [];
    syllabus.subjects.forEach(subj => {
      if (!countedSubjectIds.has(subj.subjectId)) return;
      const subjectLabel = subj.subjectId === 'computer' ? safeSettings.electiveName : subj.name;
      (subj.chapters || []).forEach(ch => {
        const entry = normalizeChapterProgress(progressMap && progressMap[ch.id]);
        if (entry.status === 'doubtful' || entry.status === 'revision') {
          const masteryGap = Math.max(0.1, 0.94 - computeChapterTheoryMastery(entry));
          boosters.push({
            chapterId: ch.id,
            title: ch.title,
            searchQuery: ch.searchQuery || ch.title,
            subjectId: subj.subjectId,
            subjectName: subjectLabel,
            status: entry.status,
            weight: Number(ch.weight) || 1,
            priorityScore: (Number(ch.weight) || 1) * masteryGap
          });
        }
      });
    });
    boosters.sort((a, b) => b.priorityScore - a.priorityScore);

    return {
      predictedPercentage,
      overallSyllabusPercent: totalChapters > 0 ? Math.round(sumCompletion / totalChapters) : 0,
      doubtfulAndRevisionCount,
      statusCounts,
      totalChapters,
      subjectScores,
      groups: activeGroups,
      boosters: boosters.slice(0, 3)
    };
  }

  function mapPrepSubjectToGoalSubject(subjectId) {
    const map = {
      maths: 'Maths',
      physics: 'Physics',
      chemistry: 'Chemistry',
      biology: 'Biology',
      english_lang: 'English',
      english_lit: 'English',
      history_civics: 'HCG',
      geography: 'HCG',
      computer: 'Computer',
      second_lang: '2nd Lang'
    };
    return map[subjectId] || 'General';
  }

  function computeDailyGoalStats(goalsArray) {
    const list = Array.isArray(goalsArray) ? goalsArray : [];
    const total = list.length;
    const completed = total > 0 ? list.filter(g => g && g.done === true).length : 0;
    const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
    return { total, completed, percent };
  }

  function computeDailyGoalStreak(goalsByDate, todayKey = getDateOffsetKey(0)) {
    if (!goalsByDate || typeof goalsByDate !== 'object') return 0;
    const hasCompleted = (key) => {
      const list = goalsByDate[key];
      return Array.isArray(list) && list.some(g => g && g.done === true);
    };
    const startOffset = hasCompleted(todayKey) ? 0 : -1;
    let streak = 0;
    for (let i = startOffset; i >= -365; i--) {
      const d = new Date(todayKey + 'T12:00:00');
      d.setDate(d.getDate() + i);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      if (hasCompleted(key)) streak += 1;
      else break;
    }
    return streak;
  }

  function getGoalSubjectBadgeClass(subject) {
    const map = {
      Maths: 'bg-white/[0.06] text-[#f4f5f4] border-white/15',
      Physics: 'bg-sky-500/10 text-sky-300 border-sky-400/20',
      Chemistry: 'bg-[#14b8a6]/12 text-[#2dd4bf] border-[#14b8a6]/25',
      Biology: 'bg-emerald-500/10 text-emerald-300 border-emerald-400/20',
      English: 'bg-white/[0.06] text-[#e2e8f0] border-white/15',
      HCG: 'bg-amber-500/10 text-amber-300 border-amber-400/20',
      Computer: 'bg-teal-500/10 text-teal-200 border-teal-400/20',
      '2nd Lang': 'bg-white/[0.06] text-[#cbd5e1] border-white/15'
    };
    return map[subject] || 'bg-white/[0.05] text-[#a1a7a5] border-white/10';
  }

  /**
   * 100% XSS-safe Daily Goal row builder (uses createElement + textContent ONLY).
   */
  function buildDailyGoalRowElement(goal, handlers = {}) {
    const row = document.createElement('div');
    row.dataset.goalId = String(goal.id || '');
    row.className = goal.done
      ? 'lg-surface-content density-row rounded-2xl px-4 py-3 border-[#14b8a6]/30 bg-[#14b8a6]/[0.06] flex items-center justify-between gap-3'
      : 'lg-surface-content density-row rounded-2xl px-4 py-3 flex items-center justify-between gap-3';

    const left = document.createElement('label');
    left.className = 'flex items-center gap-3 min-w-0 flex-1 cursor-pointer';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.checked = Boolean(goal.done);
    checkbox.className = 'w-4 h-4 rounded accent-[#14b8a6] cursor-pointer shrink-0';
    if (typeof handlers.onToggle === 'function') {
      checkbox.addEventListener('change', () => handlers.onToggle(goal.id));
    }

    const textSpan = document.createElement('span');
    textSpan.className = goal.done
      ? 'text-xs sm:text-sm font-medium text-[#6d7572] line-through break-words'
      : 'text-xs sm:text-sm font-semibold text-[#f4f5f4] break-words';
    textSpan.textContent = String(goal.text || '');

    left.appendChild(checkbox);
    left.appendChild(textSpan);

    const right = document.createElement('div');
    right.className = 'flex items-center gap-2 shrink-0';

    const subjBadge = document.createElement('span');
    subjBadge.className = `px-2 py-0.5 rounded-lg border text-[10px] font-semibold ${getGoalSubjectBadgeClass(goal.subject)}`;
    subjBadge.textContent = String(goal.subject || 'General');

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.setAttribute('aria-label', 'Delete goal');
    delBtn.className = 'w-7 h-7 rounded-lg text-[#6d7572] hover:text-rose-300 hover:bg-rose-500/15 text-sm font-bold flex items-center justify-center lg-spring';
    delBtn.textContent = '×';
    if (typeof handlers.onDelete === 'function') {
      delBtn.addEventListener('click', () => handlers.onDelete(goal.id));
    }

    right.appendChild(subjBadge);
    right.appendChild(delBtn);

    row.appendChild(left);
    row.appendChild(right);
    return row;
  }

  // --------------------------------------------------------------------------
  // 5. CATALOG & SYLLABUS LOADERS (STATIC-FIRST CDN)
  // --------------------------------------------------------------------------
  function parseCatalogTree(obj, currentPath = '') {
    let files = [];
    if (!obj || typeof obj !== 'object') return files;
    for (const key of Object.keys(obj)) {
      if (key === 'files' && Array.isArray(obj[key])) {
        const cleanFolder = currentPath.replace(/^ICSE PoDha STUDY MATERIALS\s*[\/\\]?/, '').trim() || 'General';
        for (const item of obj[key]) {
          if (!item || !item.fileId) continue;
          let subject = 'General';
          const folderLower = cleanFolder.toLowerCase();
          if (folderLower.includes('physics') || folderLower.includes('phy')) subject = 'Physics';
          else if (folderLower.includes('chemistry') || folderLower.includes('chem')) subject = 'Chemistry';
          else if (folderLower.includes('biology') || folderLower.includes('bio')) subject = 'Biology';
          else if (folderLower.includes('math')) subject = 'Mathematics';
          else if (folderLower.includes('comp') || folderLower.includes('java')) subject = 'Computer Applications';
          else if (folderLower.includes('geo')) subject = 'Geography';
          else if (folderLower.includes('history') || folderLower.includes('civics')) subject = 'History & Civics';
          else if (folderLower.includes('english') || folderLower.includes('ep1') || folderLower.includes('ep2')) subject = 'English';
          else if (folderLower.includes('robotics') || folderLower.includes('rai')) subject = 'Robotics & AI';
          else if (folderLower.includes('top school') || folderLower.includes('prelim')) subject = 'Top Schools Prelims';
          else if (folderLower.includes('all books') || folderLower.includes('arihant') || folderLower.includes('oswaal') || folderLower.includes('educart')) subject = 'All Books';

          files.push({
            id: item.fileId,
            fileId: item.fileId,
            name: item.title || 'Untitled Document',
            folder: cleanFolder,
            subject,
            description: `${item.title || 'Document'} in ${cleanFolder}`,
            date: item.date || '2026-11',
            year: typeof item.year === 'string' && item.year.trim() ? item.year.trim() : null,
            addedAt: typeof item.addedAt === 'string' && item.addedAt.trim() ? item.addedAt.trim() : null,
            isLargeFile: Boolean(item.isLargeFile),
            fallbackUrl: item.fallbackUrl || null
          });
        }
      } else if (typeof obj[key] === 'object' && obj[key] !== null) {
        const nextPath = currentPath ? `${currentPath} / ${key}` : key;
        files = files.concat(parseCatalogTree(obj[key], nextPath));
      }
    }
    return files;
  }

  async function loadCatalog(forceRefresh = false) {
    if (state.catalogFiles && !forceRefresh) return state.catalogFiles;
    if (state.catalogPromise && !forceRefresh) return state.catalogPromise;

    state.catalogPromise = (async () => {
      for (const staticPath of ['/data/catalog.json', 'data/catalog.json']) {
        try {
          const res = await fetch(staticPath);
          if (res.ok) {
            const raw = await res.json();
            const parsed = parseCatalogTree(raw);
            if (parsed.length > 0) {
              state.catalogFiles = parsed;
              return parsed;
            }
          }
        } catch (_) {}
      }
      if (API_BASE) {
        try {
          const res = await fetch(`${API_BASE}/api/catalog`, { credentials: FETCH_CREDENTIALS });
          if (res.ok) {
            const raw = await res.json();
            const parsed = parseCatalogTree(raw);
            if (parsed.length > 0) {
              state.catalogFiles = parsed;
              return parsed;
            }
          }
        } catch (_) {}
      }
      state.catalogFiles = state.catalogFiles || [];
      return state.catalogFiles;
    })();

    return state.catalogPromise;
  }

  async function loadSyllabus() {
    if (state.syllabus) return state.syllabus;
    if (state.syllabusPromise) return state.syllabusPromise;

    state.syllabusPromise = (async () => {
      for (const ep of ['/data/icse_syllabus.json', 'data/icse_syllabus.json']) {
        try {
          const res = await fetch(ep);
          if (res.ok) {
            const parsed = await res.json();
            if (parsed && Array.isArray(parsed.subjects) && parsed.subjects.length > 0) {
              state.syllabus = parsed;
              return parsed;
            }
          }
        } catch (_) {}
      }
      return null;
    })();

    return state.syllabusPromise;
  }

  // Deterministic seeded PRNG for Today's Picks
  function hashStringToUint32(str) {
    let h = 2166136261 >>> 0;
    const s = String(str || 'podha');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function createSeededRng(seedStr) {
    let a = hashStringToUint32(seedStr) || 1;
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function seededShuffle(arr, rng) {
    const copy = arr.slice();
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(rng() * (i + 1));
      const tmp = copy[i];
      copy[i] = copy[j];
      copy[j] = tmp;
    }
    return copy;
  }

  function pickFeaturedResources(allFiles, count = 6, seedStr = `podha-featured-${getDateOffsetKey(0)}`) {
    if (!Array.isArray(allFiles) || allFiles.length === 0) return [];
    const rng = createSeededRng(seedStr);
    const seenIds = new Set();
    const bySubject = new Map();
    for (const file of allFiles) {
      if (!file || !file.fileId || seenIds.has(file.fileId)) continue;
      seenIds.add(file.fileId);
      const subj = file.subject || 'General';
      if (!bySubject.has(subj)) bySubject.set(subj, []);
      bySubject.get(subj).push(file);
    }
    const subjects = seededShuffle(Array.from(bySubject.keys()).sort(), rng);
    const buckets = new Map();
    for (const subj of subjects) buckets.set(subj, seededShuffle(bySubject.get(subj), rng));

    const picks = [];
    const usedFolders = new Set();
    let progress = true;
    while (picks.length < count && progress) {
      progress = false;
      for (const subj of subjects) {
        if (picks.length >= count) break;
        const bucket = buckets.get(subj);
        if (!bucket || bucket.length === 0) continue;
        let pickIdx = bucket.findIndex(item => !usedFolders.has((item.folder || '').toLowerCase()));
        if (pickIdx === -1) pickIdx = 0;
        const [chosen] = bucket.splice(pickIdx, 1);
        if (chosen) {
          picks.push(chosen);
          usedFolders.add((chosen.folder || '').toLowerCase());
          progress = true;
        }
      }
    }
    return picks;
  }

  // --------------------------------------------------------------------------
  // 6. MUTATORS + DEBOUNCED SUPABASE CLOUD SYNC
  // --------------------------------------------------------------------------
  function findCatalogFileMeta(fileId, fallbackTitle) {
    const files = state.catalogFiles || [];
    const match = files.find(f => f.fileId === fileId);
    if (match) {
      return {
        file_id: match.fileId,
        title: String(match.name || fallbackTitle || 'Study Document').slice(0, 300),
        subject: match.subject || 'General',
        folder_path: match.folder || 'General'
      };
    }
    const rec = state.recents.find(r => r.fileId === fileId);
    if (rec) {
      return {
        file_id: rec.fileId,
        title: String(rec.name || fallbackTitle || 'Study Document').slice(0, 300),
        subject: rec.subject || 'General',
        folder_path: rec.folder || 'General'
      };
    }
    const cb = state.cloudBookmarks.find(b => b.file_id === fileId);
    if (cb) {
      return {
        file_id: cb.file_id,
        title: String(cb.title || fallbackTitle || 'Study Document').slice(0, 300),
        subject: cb.subject || 'General',
        folder_path: cb.folder_path || 'General'
      };
    }
    return {
      file_id: fileId,
      title: String(fallbackTitle || 'Study Document').slice(0, 300),
      subject: 'General',
      folder_path: 'General'
    };
  }

  function isBookmarked(fileId) {
    return state.bookmarkedIds.has(fileId);
  }

  async function toggleBookmark(fileId, title) {
    if (!fileId) return false;
    const removing = state.bookmarkedIds.has(fileId);
    if (removing) {
      state.bookmarkedIds.delete(fileId);
      state.cloudBookmarks = state.cloudBookmarks.filter(b => b.file_id !== fileId);
      showToast(`Removed bookmark${title ? `: ${title}` : ''}`);
    } else {
      state.bookmarkedIds.add(fileId);
      const meta = findCatalogFileMeta(fileId, title);
      state.cloudBookmarks = [{
        file_id: meta.file_id,
        title: meta.title,
        subject: meta.subject,
        folder_path: meta.folder_path,
        created_at: new Date().toISOString()
      }, ...state.cloudBookmarks.filter(b => b.file_id !== fileId)];
      showToast(`Bookmarked${title ? `: ${title}` : ''}`, 'amber');
    }
    persistLocalBookmarks();
    notifyDataChange('bookmarks');

    if (state.supabase && state.user) {
      try {
        if (removing) {
          await state.supabase.from('user_bookmarks').delete().eq('user_id', state.user.id).eq('file_id', fileId);
        } else {
          const meta = findCatalogFileMeta(fileId, title);
          await state.supabase.from('user_bookmarks').upsert({
            user_id: state.user.id,
            file_id: meta.file_id,
            title: meta.title,
            subject: meta.subject,
            folder_path: meta.folder_path
          }, { onConflict: 'user_id,file_id' });
        }
      } catch (_) {}
    }
    return !removing;
  }

  async function recordRecentlyViewed(fileObj) {
    if (!fileObj || !fileObj.fileId) return;
    const entry = {
      fileId: fileObj.fileId,
      name: String(fileObj.name || 'Study Document').slice(0, 300),
      folder: fileObj.folder || 'General',
      subject: fileObj.subject || 'General',
      viewedAt: Date.now()
    };
    state.recents = [entry, ...state.recents.filter(r => r.fileId !== entry.fileId)].slice(0, 20);
    persistLocalRecents();
    notifyDataChange('recents');

    if (state.supabase && state.user) {
      try {
        await state.supabase.from('user_recents').upsert({
          user_id: state.user.id,
          file_id: entry.fileId,
          title: entry.name,
          subject: entry.subject,
          folder_path: entry.folder,
          viewed_at: new Date(entry.viewedAt).toISOString()
        }, { onConflict: 'user_id,file_id' });
      } catch (_) {}
    }
  }

  async function clearRecentlyViewed() {
    state.recents = [];
    state.cloudRecents = [];
    persistLocalRecents();
    notifyDataChange('recents');
    if (state.supabase && state.user) {
      try {
        await state.supabase.from('user_recents').delete().eq('user_id', state.user.id);
      } catch (_) {}
    }
    showToast('Cleared recently viewed history');
  }

  function schedulePrepCloudSync() {
    persistLocalPrep();
    notifyDataChange('prep');
    if (!state.supabase || !state.user) {
      setSyncIndicator('Saved locally');
      return;
    }
    setSyncIndicator('Syncing...');
    if (state.prepSyncTimer) clearTimeout(state.prepSyncTimer);
    state.prepSyncTimer = setTimeout(async () => {
      if (!state.supabase || !state.user) return;
      try {
        const { error } = await state.supabase.from('user_prep_progress').upsert({
          user_id: state.user.id,
          progress_data: state.prepProgress,
          settings: state.prepSettings,
          updated_at: new Date().toISOString()
        }, { onConflict: 'user_id' });
        if (error) throw error;
        setSyncIndicator('Synced to cloud');
      } catch (_) {
        setSyncIndicator('Saved locally');
      }
    }, 1200);
  }

  function scheduleDailyGoalsCloudSync(dateKey) {
    persistLocalGoals();
    notifyDataChange('goals');
    if (!state.supabase || !state.user || !dateKey) {
      setSyncIndicator('Saved locally');
      return;
    }
    setSyncIndicator('Syncing...');
    const existing = state.goalsSyncTimers.get(dateKey);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(async () => {
      state.goalsSyncTimers.delete(dateKey);
      if (!state.supabase || !state.user) return;
      try {
        const list = Array.isArray(state.dailyGoalsByDate[dateKey]) ? state.dailyGoalsByDate[dateKey].slice(0, 50) : [];
        const { error } = await state.supabase.from('user_daily_goals').upsert({
          user_id: state.user.id,
          goal_date: dateKey,
          goals: list,
          updated_at: new Date().toISOString()
        }, { onConflict: 'user_id,goal_date' });
        if (error) throw error;
        setSyncIndicator('Synced to cloud');
      } catch (_) {
        setSyncIndicator('Saved locally');
      }
    }, 1200);
    state.goalsSyncTimers.set(dateKey, timer);
  }

  function setChapterProgress(chapterId, nextEntry) {
    if (!chapterId) return;
    state.prepProgress[chapterId] = {
      ...normalizeChapterProgress(nextEntry),
      updatedAt: Date.now()
    };
    schedulePrepCloudSync();
  }

  function updatePrepSettings(partial) {
    state.prepSettings = normalizePrepSettings({
      ...state.prepSettings,
      ...partial
    });
    schedulePrepCloudSync();
    return state.prepSettings;
  }

  function addDailyGoal(rawText, subject = 'General', showLinkToast = false) {
    const text = String(rawText || '').trim().slice(0, 140);
    if (!text) return false;
    const todayKey = getDateOffsetKey(0);
    const list = Array.isArray(state.dailyGoalsByDate[todayKey]) ? state.dailyGoalsByDate[todayKey] : [];
    if (list.length >= 50) {
      showToast('Daily limit of 50 goals reached for today', 'amber');
      return false;
    }
    if (list.some(g => g && String(g.text || '').toLowerCase() === text.toLowerCase())) {
      showToast('Already on today’s goals list');
      return false;
    }
    const newGoal = {
      id: `g_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      text,
      subject: String(subject || 'General').slice(0, 24),
      done: false,
      createdAt: Date.now()
    };
    state.dailyGoalsByDate[todayKey] = [newGoal, ...list];
    scheduleDailyGoalsCloudSync(todayKey);
    showToast(
      'Added to today’s study goals',
      'emerald',
      showLinkToast ? { href: '/goals', label: 'View Goals →' } : null
    );
    return true;
  }

  function toggleDailyGoal(goalId) {
    const todayKey = getDateOffsetKey(0);
    const list = Array.isArray(state.dailyGoalsByDate[todayKey]) ? state.dailyGoalsByDate[todayKey] : [];
    state.dailyGoalsByDate[todayKey] = list.map(g => (g.id === goalId ? { ...g, done: !g.done } : g));
    scheduleDailyGoalsCloudSync(todayKey);
  }

  function deleteDailyGoal(goalId) {
    const todayKey = getDateOffsetKey(0);
    const list = Array.isArray(state.dailyGoalsByDate[todayKey]) ? state.dailyGoalsByDate[todayKey] : [];
    state.dailyGoalsByDate[todayKey] = list.filter(g => g.id !== goalId);
    scheduleDailyGoalsCloudSync(todayKey);
  }

  function clearCompletedDailyGoals() {
    const todayKey = getDateOffsetKey(0);
    const list = Array.isArray(state.dailyGoalsByDate[todayKey]) ? state.dailyGoalsByDate[todayKey] : [];
    const remaining = list.filter(g => !g.done);
    if (remaining.length === list.length) return false;
    state.dailyGoalsByDate[todayKey] = remaining;
    scheduleDailyGoalsCloudSync(todayKey);
    showToast('Cleared completed goals');
    return true;
  }

  function moveUnfinishedFromYesterday() {
    const todayKey = getDateOffsetKey(0);
    const yesterdayKey = getDateOffsetKey(-1);
    const yList = Array.isArray(state.dailyGoalsByDate[yesterdayKey]) ? state.dailyGoalsByDate[yesterdayKey] : [];
    const unfinished = yList.filter(g => g && !g.done);
    if (unfinished.length === 0) return 0;

    const tList = Array.isArray(state.dailyGoalsByDate[todayKey]) ? state.dailyGoalsByDate[todayKey] : [];
    const existingTexts = new Set(tList.map(g => String(g.text || '').toLowerCase()));
    const carried = unfinished
      .filter(g => !existingTexts.has(String(g.text || '').toLowerCase()))
      .map((g, idx) => ({
        id: `g_${Date.now()}_c${idx}_${Math.random().toString(36).slice(2, 6)}`,
        text: String(g.text || '').slice(0, 140),
        subject: String(g.subject || 'General').slice(0, 24),
        done: false,
        createdAt: Date.now() + idx
      }));

    state.dailyGoalsByDate[todayKey] = [...carried, ...tList].slice(0, 50);
    state.dailyGoalsByDate[yesterdayKey] = yList.filter(g => g && g.done);
    scheduleDailyGoalsCloudSync(todayKey);
    scheduleDailyGoalsCloudSync(yesterdayKey);
    showToast(`Moved ${carried.length} unfinished goal(s) to today`, 'emerald');
    return carried.length;
  }

  // --------------------------------------------------------------------------
  // 7. JSON BACKUP EXPORT & STRICTLY VALIDATED IMPORT (<= 512 KB)
  // --------------------------------------------------------------------------
  const ALLOWED_BACKUP_KEYS = new Set([
    'version', 'exportedAt', 'prepProgress', 'prepSettings',
    'dailyGoals', 'bookmarks', 'recents', 'uiPrefs'
  ]);
  const MAX_BACKUP_BYTES = 512 * 1024;

  function exportBackupJson() {
    return JSON.stringify({
      version: 1,
      exportedAt: new Date().toISOString(),
      prepProgress: state.prepProgress,
      prepSettings: state.prepSettings,
      dailyGoals: state.dailyGoalsByDate,
      bookmarks: Array.from(state.bookmarkedIds),
      recents: state.recents,
      uiPrefs: state.uiPrefs
    }, null, 2);
  }

  function validateAndImportBackupJson(rawText) {
    if (typeof rawText !== 'string' || !rawText.trim()) {
      return { ok: false, error: 'Backup file is empty.' };
    }
    const byteLength = typeof TextEncoder !== 'undefined'
      ? new TextEncoder().encode(rawText).length
      : rawText.length;
    if (byteLength > MAX_BACKUP_BYTES) {
      return { ok: false, error: 'Backup file exceeds the 512 KB safety limit.' };
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (_) {
      return { ok: false, error: 'Invalid JSON syntax in backup file.' };
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'Backup root must be a JSON object.' };
    }

    const keys = Object.keys(parsed);
    if (keys.length === 0) {
      return { ok: false, error: 'Backup object contains no recognized data.' };
    }
    for (const k of keys) {
      if (!ALLOWED_BACKUP_KEYS.has(k)) {
        return { ok: false, error: `Disallowed backup field: "${k}".` };
      }
    }

    // Validate & sanitize prepProgress
    let nextPrep = state.prepProgress;
    if (parsed.prepProgress !== undefined) {
      if (!parsed.prepProgress || typeof parsed.prepProgress !== 'object' || Array.isArray(parsed.prepProgress)) {
        return { ok: false, error: 'prepProgress must be an object map.' };
      }
      const cleanProg = {};
      const chIds = Object.keys(parsed.prepProgress).slice(0, 300);
      for (const cid of chIds) {
        if (!/^[a-zA-Z0-9_-]{2,80}$/.test(cid)) continue;
        cleanProg[cid] = normalizeChapterProgress(parsed.prepProgress[cid]);
      }
      nextPrep = cleanProg;
    }

    // Validate & sanitize prepSettings
    let nextSettings = state.prepSettings;
    if (parsed.prepSettings !== undefined) {
      if (!parsed.prepSettings || typeof parsed.prepSettings !== 'object' || Array.isArray(parsed.prepSettings)) {
        return { ok: false, error: 'prepSettings must be an object.' };
      }
      nextSettings = normalizePrepSettings(parsed.prepSettings);
    }

    // Validate & sanitize dailyGoals
    let nextGoals = state.dailyGoalsByDate;
    if (parsed.dailyGoals !== undefined) {
      if (!parsed.dailyGoals || typeof parsed.dailyGoals !== 'object' || Array.isArray(parsed.dailyGoals)) {
        return { ok: false, error: 'dailyGoals must be an object keyed by YYYY-MM-DD.' };
      }
      const cleanGoals = {};
      for (const [dateKey, arr] of Object.entries(parsed.dailyGoals)) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !Array.isArray(arr)) continue;
        cleanGoals[dateKey] = arr
          .filter(g => g && typeof g === 'object' && typeof g.text === 'string' && g.text.trim())
          .slice(0, 50)
          .map((g, idx) => ({
            id: typeof g.id === 'string' && g.id.trim() ? g.id.trim().slice(0, 64) : `g_imp_${dateKey}_${idx}`,
            text: g.text.trim().slice(0, 140),
            subject: String(g.subject || 'General').trim().slice(0, 24),
            done: Boolean(g.done),
            createdAt: Number(g.createdAt) || Date.now()
          }));
      }
      nextGoals = cleanGoals;
    }

    // Validate & sanitize bookmarks
    let nextBookmarks = state.bookmarkedIds;
    if (parsed.bookmarks !== undefined) {
      if (!Array.isArray(parsed.bookmarks)) {
        return { ok: false, error: 'bookmarks must be an array of file IDs.' };
      }
      nextBookmarks = new Set(
        parsed.bookmarks
          .filter(id => typeof id === 'string' && id.trim().length > 0 && id.trim().length <= 256)
          .map(id => id.trim())
          .slice(0, 500)
      );
    }

    // Validate & sanitize recents
    let nextRecents = state.recents;
    if (parsed.recents !== undefined) {
      if (!Array.isArray(parsed.recents)) {
        return { ok: false, error: 'recents must be an array.' };
      }
      nextRecents = parsed.recents
        .filter(r => r && typeof r === 'object' && typeof r.fileId === 'string' && r.fileId.trim())
        .slice(0, 20)
        .map(r => ({
          fileId: r.fileId.trim().slice(0, 256),
          name: String(r.name || 'Study Document').trim().slice(0, 300),
          folder: String(r.folder || 'General').trim().slice(0, 200),
          subject: String(r.subject || 'General').trim().slice(0, 80),
          viewedAt: Number(r.viewedAt) || Date.now()
        }));
    }

    // Commit validated backup
    state.prepProgress = nextPrep;
    state.prepSettings = nextSettings;
    state.dailyGoalsByDate = nextGoals;
    state.bookmarkedIds = nextBookmarks;
    state.recents = nextRecents;

    persistLocalPrep();
    persistLocalGoals();
    persistLocalBookmarks();
    persistLocalRecents();

    if (parsed.uiPrefs && typeof parsed.uiPrefs === 'object' && !Array.isArray(parsed.uiPrefs)) {
      saveUiPrefs(parsed.uiPrefs);
    }

    if (state.supabase && state.user) {
      schedulePrepCloudSync();
      scheduleDailyGoalsCloudSync(getDateOffsetKey(0));
    }

    notifyDataChange('import');
    return { ok: true };
  }

  function resetAllLocalProgress() {
    state.prepProgress = {};
    state.prepSettings = { ...DEFAULT_PREP_SETTINGS };
    state.dailyGoalsByDate = {};
    state.bookmarkedIds = new Set();
    state.recents = [];
    try {
      localStorage.removeItem(STORAGE_KEYS.PREP_PROGRESS);
      localStorage.removeItem(STORAGE_KEYS.PREP_SETTINGS);
      localStorage.removeItem(STORAGE_KEYS.DAILY_GOALS);
      localStorage.removeItem(STORAGE_KEYS.BOOKMARKS);
      localStorage.removeItem(STORAGE_KEYS.RECENT);
    } catch (_) {}
    notifyDataChange('reset');
    showToast('All local progress cleared');
  }

  // --------------------------------------------------------------------------
  // 8. PUBLIC CONFIG, SUPABASE AUTH (PKCE + RETURN PATH) & CLOUD HYDRATION
  // --------------------------------------------------------------------------
  async function loadPublicConfig() {
    if (!API_BASE) return state.publicConfig;
    try {
      const res = await fetch(`${API_BASE}/api/config`);
      if (res.ok) {
        const data = await res.json();
        if (data && data.telegramChannelLink) {
          state.publicConfig.telegramChannelLink = data.telegramChannelLink;
        }
        if (data && data.supabaseEnabled && data.supabaseUrl && data.supabasePublishableKey) {
          state.publicConfig.supabaseEnabled = true;
          state.publicConfig.supabaseUrl = data.supabaseUrl;
          state.publicConfig.supabasePublishableKey = data.supabasePublishableKey;
        }
      }
    } catch (_) {}
    return state.publicConfig;
  }

  function cleanOAuthCallbackUrl() {
    try {
      const url = new URL(window.location.href);
      let changed = false;
      for (const param of ['code', 'state', 'error', 'error_description']) {
        if (url.searchParams.has(param)) {
          url.searchParams.delete(param);
          changed = true;
        }
      }
      if (url.hash && /access_token=|refresh_token=|error=/.test(url.hash)) {
        url.hash = '';
        changed = true;
      }
      if (changed) {
        const clean = url.pathname + (url.search || '') + (url.hash || '');
        window.history.replaceState({}, document.title, clean || '/');
      }
    } catch (_) {}
  }

  function consumeSafeAuthReturnPath() {
    try {
      const saved = sessionStorage.getItem(AUTH_RETURN_SESSION_KEY);
      if (!saved) return;
      sessionStorage.removeItem(AUTH_RETURN_SESSION_KEY);
      // Only permit clean same-origin root-relative paths
      if (/^\/(?!\/)[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]*$/.test(saved)) {
        const current = window.location.pathname + window.location.search + window.location.hash;
        if (saved !== current && window.location.pathname === '/') {
          window.location.replace(saved);
        }
      }
    } catch (_) {}
  }

  async function signInWithGoogle() {
    if (!state.supabase) {
      showToast('Cloud sign-in is not configured on this host', 'amber');
      return;
    }
    try {
      const returnPath = window.location.pathname + window.location.search + window.location.hash;
      if (returnPath && returnPath.startsWith('/') && !returnPath.startsWith('//')) {
        sessionStorage.setItem(AUTH_RETURN_SESSION_KEY, returnPath);
      }
    } catch (_) {}

    try {
      const { error } = await state.supabase.auth.signInWithOAuth({
        provider: 'google',
        options: {
          redirectTo: window.location.origin + '/'
        }
      });
      if (error) showToast(error.message || 'Unable to start Google Sign-In', 'amber');
    } catch (_) {
      showToast('Unable to start Google Sign-In right now', 'amber');
    }
  }

  async function signOut() {
    if (!state.supabase) return;
    try {
      await state.supabase.auth.signOut();
    } catch (_) {}
    handleUserSignedOut();
    showToast('Signed out — continuing in guest mode');
  }

  async function fetchOrRetryProfile(userId) {
    if (!state.supabase || !userId) return null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const { data, error } = await state.supabase
        .from('profiles')
        .select('id, display_name, avatar_url, role, is_muted')
        .eq('id', userId)
        .maybeSingle();
      if (!error && data) return data;
      if (attempt === 0) await new Promise(r => setTimeout(r, 350));
    }
    return null;
  }

  async function updateProfileDisplayName(newName) {
    if (!state.supabase || !state.user) {
      return { ok: false, error: 'Sign in with Google first.' };
    }
    const trimmed = String(newName || '').trim();
    if (trimmed.length < 2 || trimmed.length > 32) {
      return { ok: false, error: 'Display name must be between 2 and 32 characters.' };
    }
    try {
      const { data, error } = await state.supabase
        .from('profiles')
        .update({ display_name: trimmed })
        .eq('id', state.user.id)
        .select('id, display_name, avatar_url, role, is_muted')
        .single();
      if (error) throw error;
      state.profile = data;
      updateHeaderAuthUI();
      notifyAuthChange();
      return { ok: true, profile: data };
    } catch (err) {
      return { ok: false, error: (err && err.message) || 'Could not update display name.' };
    }
  }

  async function syncAllCloudDataNow() {
    if (!state.supabase || !state.user) {
      setSyncIndicator('Saved locally');
      return false;
    }
    const userId = state.user.id;
    setSyncIndicator('Syncing...');

    // 1. Merge & fetch bookmarks
    try {
      if (state.mergedUserId !== userId && state.bookmarkedIds.size > 0) {
        const rows = Array.from(state.bookmarkedIds).map(id => {
          const meta = findCatalogFileMeta(id);
          return {
            user_id: userId,
            file_id: meta.file_id,
            title: meta.title,
            subject: meta.subject,
            folder_path: meta.folder_path
          };
        });
        await state.supabase.from('user_bookmarks').upsert(rows, { onConflict: 'user_id,file_id', ignoreDuplicates: true });
      }
      const { data: bmRows } = await state.supabase
        .from('user_bookmarks')
        .select('id, file_id, title, subject, folder_path, created_at')
        .eq('user_id', userId)
        .order('created_at', { ascending: false });
      if (Array.isArray(bmRows)) {
        state.cloudBookmarks = bmRows;
        state.bookmarkedIds = new Set(bmRows.map(r => r.file_id));
        persistLocalBookmarks();
      }
    } catch (_) {}

    // 2. Fetch recents
    try {
      const { data: recRows } = await state.supabase
        .from('user_recents')
        .select('id, file_id, title, subject, folder_path, viewed_at')
        .eq('user_id', userId)
        .order('viewed_at', { ascending: false })
        .limit(20);
      if (Array.isArray(recRows)) {
        state.cloudRecents = recRows;
        if (recRows.length > 0) {
          state.recents = recRows.map(r => ({
            fileId: r.file_id,
            name: r.title,
            folder: r.folder_path || 'General',
            subject: r.subject || 'General',
            viewedAt: new Date(r.viewed_at).getTime() || Date.now()
          }));
          persistLocalRecents();
        }
      }
    } catch (_) {}

    // 3. Merge user_prep_progress (newer updatedAt wins per chapter)
    try {
      const { data } = await state.supabase
        .from('user_prep_progress')
        .select('progress_data, settings')
        .eq('user_id', userId)
        .maybeSingle();

      const cloudProg = (data && data.progress_data && typeof data.progress_data === 'object') ? data.progress_data : {};
      const merged = {};
      const allIds = new Set([...Object.keys(state.prepProgress), ...Object.keys(cloudProg)]);
      let pushPrep = !data;

      allIds.forEach(cid => {
        const loc = state.prepProgress[cid] ? normalizeChapterProgress(state.prepProgress[cid]) : null;
        const cld = cloudProg[cid] ? normalizeChapterProgress(cloudProg[cid]) : null;
        if (loc && cld) {
          if (loc.updatedAt > cld.updatedAt) {
            merged[cid] = loc;
            pushPrep = true;
          } else {
            merged[cid] = cld;
          }
        } else if (loc) {
          merged[cid] = loc;
          pushPrep = true;
        } else if (cld) {
          merged[cid] = cld;
        }
      });

      state.prepProgress = merged;
      if (data && data.settings && typeof data.settings === 'object') {
        state.prepSettings = normalizePrepSettings({ ...state.prepSettings, ...data.settings });
      }
      persistLocalPrep();

      if (pushPrep) {
        await state.supabase.from('user_prep_progress').upsert({
          user_id: userId,
          progress_data: state.prepProgress,
          settings: state.prepSettings,
          updated_at: new Date().toISOString()
        }, { onConflict: 'user_id' });
      }
    } catch (_) {}

    // 4. Merge last 14 days of user_daily_goals
    try {
      const sinceDate = getDateOffsetKey(-14);
      const { data: rows } = await state.supabase
        .from('user_daily_goals')
        .select('goal_date, goals')
        .eq('user_id', userId)
        .gte('goal_date', sinceDate)
        .order('goal_date', { ascending: false });

      if (Array.isArray(rows)) {
        const cloudMap = {};
        rows.forEach(r => { if (r && r.goal_date && Array.isArray(r.goals)) cloudMap[r.goal_date] = r.goals; });
        const datesToPush = [];
        const allDates = new Set([...Object.keys(state.dailyGoalsByDate), ...Object.keys(cloudMap)]);
        allDates.forEach(dateKey => {
          if (dateKey < sinceDate) return;
          const localList = Array.isArray(state.dailyGoalsByDate[dateKey]) ? state.dailyGoalsByDate[dateKey] : [];
          const cloudList = Array.isArray(cloudMap[dateKey]) ? cloudMap[dateKey] : [];
          const byId = new Map();
          cloudList.forEach(g => { if (g && g.id) byId.set(g.id, g); });
          let hadExtra = false;
          localList.forEach(g => {
            if (g && g.id) {
              if (!byId.has(g.id)) {
                byId.set(g.id, g);
                hadExtra = true;
              } else if (g.done && !byId.get(g.id).done) {
                byId.set(g.id, g);
                hadExtra = true;
              }
            }
          });
          const mergedList = Array.from(byId.values()).slice(0, 50);
          state.dailyGoalsByDate[dateKey] = mergedList;
          if (hadExtra && mergedList.length > 0) {
            datesToPush.push({
              user_id: userId,
              goal_date: dateKey,
              goals: mergedList,
              updated_at: new Date().toISOString()
            });
          }
        });
        persistLocalGoals();
        if (datesToPush.length > 0) {
          await state.supabase.from('user_daily_goals').upsert(datesToPush, { onConflict: 'user_id,goal_date' });
        }
      }
    } catch (_) {}

    state.mergedUserId = userId;
    setSyncIndicator('Synced to cloud');
    notifyDataChange('cloudSync');
    return true;
  }

  async function handleUserSignedIn(user) {
    const isNew = !state.user || state.user.id !== user.id;
    state.user = user;
    const prof = await fetchOrRetryProfile(user.id);
    state.profile = prof || {
      id: user.id,
      display_name: 'ICSE Student',
      avatar_url: null,
      role: 'student',
      is_muted: false
    };
    updateHeaderAuthUI();
    notifyAuthChange();

    if (isNew) {
      await syncAllCloudDataNow();
    }
    consumeSafeAuthReturnPath();
  }

  function handleUserSignedOut() {
    state.user = null;
    state.profile = null;
    state.cloudBookmarks = [];
    state.cloudRecents = [];
    state.mergedUserId = null;
    setSyncIndicator('Saved locally');
    updateHeaderAuthUI();
    notifyAuthChange();
    notifyDataChange('signOut');
  }

  async function initSupabase() {
    await loadPublicConfig();
    if (!state.publicConfig.supabaseEnabled || !global.supabase || typeof global.supabase.createClient !== 'function') {
      updateHeaderAuthUI();
      notifyAuthChange();
      return null;
    }

    try {
      state.supabase = global.supabase.createClient(
        state.publicConfig.supabaseUrl,
        state.publicConfig.supabasePublishableKey,
        {
          auth: {
            flowType: 'pkce',
            detectSessionInUrl: true,
            persistSession: true,
            autoRefreshToken: true
          }
        }
      );
    } catch (_) {
      return null;
    }

    const controls = document.getElementById('communityHeaderControls');
    if (controls) controls.classList.remove('hidden');

    state.supabase.auth.onAuthStateChange((_event, session) => {
      if (session && session.user) {
        cleanOAuthCallbackUrl();
        handleUserSignedIn(session.user);
      } else {
        handleUserSignedOut();
      }
    });

    try {
      const { data } = await state.supabase.auth.getSession();
      if (data && data.session && data.session.user) {
        cleanOAuthCallbackUrl();
        await handleUserSignedIn(data.session.user);
      } else {
        updateHeaderAuthUI();
        notifyAuthChange();
      }
    } catch (_) {
      updateHeaderAuthUI();
      notifyAuthChange();
    }

    return state.supabase;
  }

  // --------------------------------------------------------------------------
  // 9. SHARED HEADER, ACCOUNT DROPDOWN & MOBILE DOCK HYDRATION
  // --------------------------------------------------------------------------
  function updateHeaderAuthUI() {
    if (typeof document === 'undefined') return;
    const signedOutSlot = document.getElementById('authSignedOutSlot');
    const signedInSlot = document.getElementById('authSignedInSlot');
    const nameEl = document.getElementById('headerUserDisplayName');
    const modBadge = document.getElementById('headerUserModBadge');
    const avatarImg = document.getElementById('headerUserAvatarImg');
    const avatarInit = document.getElementById('headerUserAvatarInitials');
    const mobileAvatarImg = document.getElementById('mobileHeaderAvatarImg');
    const mobileAvatarInit = document.getElementById('mobileHeaderAvatarInitials');

    const signedIn = Boolean(state.user);
    if (signedOutSlot) signedOutSlot.classList.toggle('hidden', signedIn);
    if (signedInSlot) signedInSlot.classList.toggle('hidden', !signedIn);

    const displayName = (state.profile && state.profile.display_name) || (signedIn ? 'ICSE Student' : 'Guest');
    const isAdmin = Boolean(state.profile && state.profile.role === 'admin');
    const avatarUrl = state.profile ? state.profile.avatar_url : null;

    if (signedIn) {
      if (nameEl) nameEl.textContent = displayName;
      if (modBadge) modBadge.classList.toggle('hidden', !isAdmin);
      applyAvatarElement(avatarImg, avatarInit, avatarUrl, displayName);
      applyAvatarElement(mobileAvatarImg, mobileAvatarInit, avatarUrl, displayName);
    } else {
      if (mobileAvatarImg) mobileAvatarImg.classList.add('hidden');
      if (mobileAvatarInit) {
        mobileAvatarInit.textContent = 'ME';
        mobileAvatarInit.classList.remove('hidden');
      }
    }
  }

  function initAccountDropdown() {
    const toggleBtn = document.getElementById('accountMenuToggleBtn');
    const menu = document.getElementById('accountDropdownMenu');
    if (!toggleBtn || !menu) return;

    toggleBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const open = menu.classList.toggle('hidden');
      toggleBtn.setAttribute('aria-expanded', String(!open));
    });

    document.addEventListener('click', (e) => {
      if (!menu.classList.contains('hidden') && !menu.contains(e.target) && !toggleBtn.contains(e.target)) {
        menu.classList.add('hidden');
        toggleBtn.setAttribute('aria-expanded', 'false');
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !menu.classList.contains('hidden')) {
        menu.classList.add('hidden');
        toggleBtn.setAttribute('aria-expanded', 'false');
      }
    });
  }

  function updateHeaderSavedCount() {
    if (typeof document === 'undefined') return;
    const count = state.bookmarkedIds ? state.bookmarkedIds.size : 0;
    document.querySelectorAll('[data-saved-count]').forEach(el => {
      el.textContent = count.toLocaleString();
    });
  }

  function highlightActiveNavigation(activeRoute) {
    if (typeof document === 'undefined') return;
    document.querySelectorAll('[data-nav-route]').forEach(el => {
      const isActive = el.getAttribute('data-nav-route') === activeRoute;
      el.classList.toggle('lg-pill-active', isActive);
      el.classList.toggle('font-semibold', isActive);
      el.classList.toggle('text-[#a1a7a5]', !isActive);
      if (isActive) el.setAttribute('aria-current', 'page');
      else el.removeAttribute('aria-current');
    });

    const mobileTargetRoute = (activeRoute === 'papers' || activeRoute === 'evaluate') ? 'prep' : activeRoute;
    document.querySelectorAll('[data-mobile-nav]').forEach(el => {
      const isActive = el.getAttribute('data-mobile-nav') === mobileTargetRoute;
      el.classList.toggle('lg-pill-active', isActive);
      el.classList.toggle('font-semibold', isActive);
      el.classList.toggle('text-[#a1a7a5]', !isActive);
      el.classList.toggle('font-medium', !isActive);
      if (isActive) el.setAttribute('aria-current', 'page');
      else el.removeAttribute('aria-current');
    });
  }

  function initGlobalCommandSearchShortcut() {
    if (typeof document === 'undefined') return;
    document.addEventListener('keydown', (e) => {
      const isCmdK = (e.ctrlKey || e.metaKey) && (e.key === 'k' || e.key === 'K');
      const activeTag = (document.activeElement && document.activeElement.tagName || '').toLowerCase();
      const isTyping = activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select';
      const isSlash = e.key === '/' && !isTyping && !e.ctrlKey && !e.metaKey && !e.altKey;
      if (!isCmdK && !isSlash) return;

      const targetInput =
        document.getElementById('homeSearchInput') ||
        document.getElementById('searchInput') ||
        document.getElementById('prepChapterSearchInput') ||
        document.getElementById('youtubeSearchInput');

      if (targetInput) {
        e.preventDefault();
        targetInput.focus();
        if (typeof targetInput.select === 'function' && isCmdK) targetInput.select();
        if (targetInput.id === 'homeSearchInput' && typeof window !== 'undefined' && (window.scrollY || 0) > 220) {
          window.scrollTo({ top: 0, behavior: 'smooth' });
        }
      } else if (isCmdK && typeof window !== 'undefined' && window.location) {
        e.preventDefault();
        window.location.href = '/vault';
      }
    });
  }

  async function initPage(activeRoute) {
    loadAllLocalState();
    highlightActiveNavigation(activeRoute);
    updateHeaderSavedCount();
    onDataChange(() => updateHeaderSavedCount());
    initAccountDropdown();
    initGlobalCommandSearchShortcut();

    const signInBtn = document.getElementById('googleSignInHeaderBtn');
    if (signInBtn) signInBtn.addEventListener('click', signInWithGoogle);
    const signOutBtn = document.getElementById('headerSignOutBtn');
    if (signOutBtn) signOutBtn.addEventListener('click', signOut);

    // Clean legacy verification keys if left over
    try {
      localStorage.removeItem('podha_resources_expiry');
      localStorage.removeItem('podha_resources_verified_at');
    } catch (_) {}

    await initSupabase();
  }

  // Apply UI prefs immediately as script evaluates to avoid any flash
  loadAllLocalState();

  const PodhaCore = {
    STORAGE_KEYS,
    SUBJECT_DIRECTORY,
    API_BASE,
    FETCH_CREDENTIALS,
    state,
    escapeHtml,
    isValidHttpsUrl,
    getDateOffsetKey,
    formatRelativeTime,
    getDisplayInitials,
    applyAvatarElement,
    showToast,
    loadUiPrefs,
    saveUiPrefs,
    applyUiPrefs,
    loadAllLocalState,
    normalizeChapterProgress,
    normalizePrepSettings,
    computeChapterCompletion,
    computeChapterTheoryMastery,
    computeCisceBestOf5Prediction,
    mapPrepSubjectToGoalSubject,
    computeDailyGoalStats,
    computeDailyGoalStreak,
    getGoalSubjectBadgeClass,
    buildDailyGoalRowElement,
    parseCatalogTree,
    loadCatalog,
    loadSyllabus,
    pickFeaturedResources,
    findCatalogFileMeta,
    isBookmarked,
    toggleBookmark,
    recordRecentlyViewed,
    clearRecentlyViewed,
    setChapterProgress,
    updatePrepSettings,
    addDailyGoal,
    toggleDailyGoal,
    deleteDailyGoal,
    clearCompletedDailyGoals,
    moveUnfinishedFromYesterday,
    exportBackupJson,
    validateAndImportBackupJson,
    resetAllLocalProgress,
    signInWithGoogle,
    signOut,
    updateProfileDisplayName,
    syncAllCloudDataNow,
    onAuthChange,
    onDataChange,
    highlightActiveNavigation,
    initPage
  };

  global.PodhaCore = PodhaCore;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = PodhaCore;
  }
})(typeof window !== 'undefined' ? window : globalThis);
