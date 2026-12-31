/**
 * PoDha ICSE — Dedicated Daily Goals Controller (js/goals.js)
 * Uses PodhaCore shared stats, streak, XSS-safe buildDailyGoalRowElement, and debounced cloud sync.
 */
(function () {
  'use strict';

  let activeFilter = 'all';

  function core() {
    return window.PodhaCore;
  }

  function renderGoals() {
    const c = core();
    const todayKey = c.getDateOffsetKey(0);
    const yesterdayKey = c.getDateOffsetKey(-1);
    const todayGoals = Array.isArray(c.state.dailyGoalsByDate[todayKey]) ? c.state.dailyGoalsByDate[todayKey] : [];
    const stats = c.computeDailyGoalStats(todayGoals);
    const streak = c.computeDailyGoalStreak(c.state.dailyGoalsByDate, todayKey);

    const dateLbl = document.getElementById('dailyGoalsDateLabel');
    const streakEl = document.getElementById('dailyGoalStreakBadge');
    const ringPct = document.getElementById('dailyGoalRingPct');
    const ringCircle = document.getElementById('dailyGoalRingCircle');
    const summaryEl = document.getElementById('dailyGoalSummaryText');
    const linearBar = document.getElementById('dailyGoalLinearBar');

    if (dateLbl) dateLbl.textContent = new Date().toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short' });
    if (streakEl) streakEl.textContent = `${streak}-day streak`;
    if (ringPct) ringPct.textContent = `${stats.percent}%`;
    if (ringCircle) {
      const circumference = 263.89;
      ringCircle.setAttribute('stroke-dashoffset', (circumference - (circumference * stats.percent) / 100).toFixed(2));
      ringCircle.setAttribute('stroke', stats.percent === 100 && stats.total > 0 ? '#14b8a6' : '#f4f5f4');
    }
    if (summaryEl) summaryEl.textContent = `${stats.percent}% — ${stats.completed} of ${stats.total} goals completed`;
    if (linearBar) linearBar.style.width = `${stats.percent}%`;

    // Yesterday banner
    const yBanner = document.getElementById('yesterdayGoalsBanner');
    const yCountEl = document.getElementById('yesterdayUnfinishedCount');
    const yList = Array.isArray(c.state.dailyGoalsByDate[yesterdayKey]) ? c.state.dailyGoalsByDate[yesterdayKey] : [];
    const yUnfinished = yList.filter(g => g && !g.done).length;
    if (yBanner) yBanner.classList.toggle('hidden', yUnfinished === 0);
    if (yCountEl) yCountEl.textContent = String(yUnfinished);

    // Last 7 days bar strip
    const weekEl = document.getElementById('dailyGoalsWeekBars');
    if (weekEl) {
      weekEl.innerHTML = '';
      for (let offset = -6; offset <= 0; offset++) {
        const dk = c.getDateOffsetKey(offset);
        const dayStats = c.computeDailyGoalStats(c.state.dailyGoalsByDate[dk] || []);
        const col = document.createElement('div');
        col.className = 'flex flex-col items-center gap-1 h-full justify-end';

        const barWrap = document.createElement('div');
        barWrap.className = 'w-full h-10 rounded-md bg-white/[0.07] flex items-end overflow-hidden';
        barWrap.title = `${dk}: ${dayStats.percent}% (${dayStats.completed}/${dayStats.total})`;

        const fill = document.createElement('div');
        fill.className = offset === 0
          ? 'w-full rounded-t-md bg-[#f4f5f4] transition-all duration-300'
          : (dayStats.percent >= 100 && dayStats.total > 0 ? 'w-full rounded-t-md bg-[#14b8a6]' : 'w-full rounded-t-md bg-white/35');
        fill.style.height = `${dayStats.percent > 0 ? Math.max(12, dayStats.percent) : 0}%`;
        barWrap.appendChild(fill);

        const dObj = new Date(dk + 'T12:00:00');
        const dayLbl = document.createElement('span');
        dayLbl.className = offset === 0 ? 'text-[10px] font-bold text-[#f4f5f4]' : 'text-[10px] font-medium text-[#6d7572]';
        dayLbl.textContent = dObj.toLocaleDateString('en-US', { weekday: 'narrow' });

        col.appendChild(barWrap);
        col.appendChild(dayLbl);
        weekEl.appendChild(col);
      }
    }

    // Checklist rows (strictly XSS-safe via PodhaCore.buildDailyGoalRowElement)
    const listEl = document.getElementById('dailyGoalsList');
    if (!listEl) return;
    listEl.innerHTML = '';

    const visible = todayGoals.filter(g => {
      if (activeFilter === 'pending') return !g.done;
      if (activeFilter === 'completed') return g.done;
      return true;
    });

    if (visible.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'py-10 text-center text-xs text-[#6d7572] lg-surface-content rounded-2xl';
      empty.textContent = todayGoals.length === 0
        ? 'No goals set for today yet. Add a study goal above or tap "+ Pull Weak Chapters".'
        : 'No goals match this filter.';
      listEl.appendChild(empty);
    } else {
      visible.forEach(goal => {
        listEl.appendChild(c.buildDailyGoalRowElement(goal, {
          onToggle: (id) => c.toggleDailyGoal(id),
          onDelete: (id) => c.deleteDailyGoal(id)
        }));
      });
    }
  }

  async function pullWeakChapters() {
    const c = core();
    const syl = await c.loadSyllabus();
    if (!syl) return;
    const todayKey = c.getDateOffsetKey(0);
    const existing = Array.isArray(c.state.dailyGoalsByDate[todayKey]) ? c.state.dailyGoalsByDate[todayKey] : [];
    const existingLower = new Set(existing.map(g => String(g.text || '').toLowerCase()));

    const candidates = [];
    syl.subjects.forEach(s => {
      (s.chapters || []).forEach(ch => {
        const p = c.normalizeChapterProgress(c.state.prepProgress[ch.id]);
        if (p.status === 'doubtful' || p.status === 'revision') {
          const label = p.status === 'doubtful' ? `Clear Doubts: ${ch.title}` : `Revise: ${ch.title}`;
          if (!existingLower.has(label.toLowerCase())) {
            candidates.push({
              text: label.slice(0, 140),
              subject: c.mapPrepSubjectToGoalSubject(s.subjectId),
              priority: (Number(ch.weight) || 1) * (p.status === 'doubtful' ? 1.5 : 1)
            });
          }
        }
      });
    });

    candidates.sort((a, b) => b.priority - a.priority);
    const picks = candidates.slice(0, 2);
    if (picks.length === 0) {
      c.showToast('No new Doubtful or Revision Needed chapters in Prep Tracker', 'amber');
      return;
    }
    picks.forEach(item => c.addDailyGoal(item.text, item.subject));
  }

  document.addEventListener('DOMContentLoaded', () => {
    const c = core();
    c.initPage('goals');
    if (window.PodhaChat) window.PodhaChat.init();

    const input = document.getElementById('dailyGoalInput');
    const subjSel = document.getElementById('dailyGoalSubjectSelect');
    const addBtn = document.getElementById('addDailyGoalBtn');
    const submitInput = () => {
      if (!input) return;
      if (c.addDailyGoal(input.value, subjSel ? subjSel.value : 'General')) {
        input.value = '';
        input.focus();
      }
    };

    if (addBtn) addBtn.addEventListener('click', submitInput);
    if (input) input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submitInput(); }
    });

    document.querySelectorAll('[data-preset-goal]').forEach(btn => {
      btn.addEventListener('click', () => {
        c.addDailyGoal(btn.getAttribute('data-preset-goal'), btn.getAttribute('data-preset-subject') || 'General');
      });
    });

    const pullBtn = document.getElementById('pullWeakChaptersBtn');
    if (pullBtn) pullBtn.addEventListener('click', pullWeakChapters);

    const moveBtn = document.getElementById('moveYesterdayGoalsBtn');
    if (moveBtn) moveBtn.addEventListener('click', () => c.moveUnfinishedFromYesterday());

    const clearBtn = document.getElementById('clearCompletedGoalsBtn');
    if (clearBtn) clearBtn.addEventListener('click', () => c.clearCompletedDailyGoals());

    document.querySelectorAll('.goal-filter-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        activeFilter = btn.getAttribute('data-goal-filter') || 'all';
        document.querySelectorAll('.goal-filter-btn').forEach(b => {
          const active = b.getAttribute('data-goal-filter') === activeFilter;
          b.className = active
            ? 'goal-filter-btn lg-spring px-3.5 min-h-[34px] rounded-xl lg-pill-active text-xs font-semibold'
            : 'goal-filter-btn lg-spring px-3.5 min-h-[34px] rounded-xl obs-chip text-xs font-semibold';
        });
        renderGoals();
      });
    });

    c.onDataChange(() => renderGoals());
    renderGoals();
  });
})();
