/**
 * PoDha ICSE — Dedicated CISCE Auto Test Paper Generator Controller (js/papers.js)
 *
 * Features:
 *  - Dedicated /papers route controller reading ?subject= on load
 *  - Reads Prep Tracker progress via PodhaCore so "Pick Weak / Doubtful" works seamlessly
 *  - Signed-out Obsidian lock gate vs signed-in live IST quota + 20s cooldown + My Recent Papers
 *  - 100% XSS-safe DOM paper rendering (document.createElement + textContent ONLY; zero innerHTML)
 *  - 2-column (1fr auto) question & subpart alignment so [marks] never dangle below MCQ options
 *  - Bulletproof A4 Print / Save as PDF with body.is-printing-paper & clean PDF filename
 */
(function () {
  'use strict';

  const AI_MAX_CHAPTERS = 15;
  let aiSubjectId = 'physics';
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
  let aiWallet = { paperCredits: 0, evalCredits: 0 };
  let aiCheckoutEnabled = false;
  let aiBillingRedirecting = false;

  function core() {
    return window.PodhaCore;
  }

  function syncUrlAndPrepLink() {
    try {
      const url = new URL(window.location.href);
      if (aiSubjectId) {
        url.searchParams.set('subject', aiSubjectId);
      }
      window.history.replaceState({}, document.title, url.pathname + (url.search || ''));
    } catch (_) {}

    const backTab = document.getElementById('papersBackToPrepTab');
    if (backTab && aiSubjectId) {
      backTab.href = `/prep?subject=${encodeURIComponent(aiSubjectId)}`;
    }
    const evalTab = document.getElementById('papersToEvaluateTab');
    if (evalTab) {
      evalTab.href = aiSubjectId ? `/evaluate?subject=${encodeURIComponent(aiSubjectId)}` : '/evaluate';
    }
  }

  function getAiSubjectList() {
    const syl = core().state.syllabus;
    return syl && Array.isArray(syl.subjects) ? syl.subjects : [];
  }

  function getAiSubjectRecord(subjectId) {
    const list = getAiSubjectList();
    if (list.length === 0) return null;
    return list.find(s => s.subjectId === subjectId) || list[0];
  }

  function findSubjectByDisplayName(subjectName) {
    const norm = String(subjectName || '').trim().toLowerCase();
    if (!norm) return null;
    const list = getAiSubjectList();
    return list.find(s => {
      const disp = getAiSubjectDisplayName(s).toLowerCase();
      return disp === norm || String(s.name || '').toLowerCase() === norm || String(s.shortName || '').toLowerCase() === norm;
    }) || null;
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
    const seed = weak.length > 0
      ? weak.slice(0, Math.min(5, AI_MAX_CHAPTERS))
      : subj.chapters.slice(0, Math.min(3, subj.chapters.length));
    seed.forEach(ch => aiSelectedChapters.add(ch.title));
  }

  /**
   * Parses ?chapters= query parameter for weak-chapter deep-linking from /evaluate.
   * Supports both '|'-delimited lists and comma-separated lists (matching syllabus
   * chapter titles containing commas intact before splitting remaining segments).
   */
  function applyChaptersFromUrlParam(rawParam, subj) {
    if (!rawParam || !subj || !Array.isArray(subj.chapters) || subj.chapters.length === 0) {
      return false;
    }
    const raw = String(rawParam).trim();
    if (!raw) return false;

    const titleMap = new Map();
    subj.chapters.forEach(ch => {
      titleMap.set(ch.title.trim().toLowerCase(), ch.title);
    });

    const matched = new Set();

    if (raw.includes('|')) {
      raw.split('|').forEach(part => {
        const clean = part.trim().toLowerCase();
        if (!clean) return;
        if (titleMap.has(clean)) {
          matched.add(titleMap.get(clean));
        } else {
          for (const [normKey, canonicalTitle] of titleMap.entries()) {
            if (normKey.includes(clean) || clean.includes(normKey)) {
              matched.add(canonicalTitle);
              break;
            }
          }
        }
      });
    } else {
      // Match multi-part chapter names (which may themselves contain commas) longest-first
      let remaining = raw.toLowerCase();
      const sortedEntries = Array.from(titleMap.entries()).sort((a, b) => b[0].length - a[0].length);
      for (const [normKey, canonicalTitle] of sortedEntries) {
        if (remaining.includes(normKey)) {
          matched.add(canonicalTitle);
          remaining = remaining.replace(normKey, ' ');
        }
      }
      remaining.split(',').forEach(part => {
        const clean = part.trim();
        if (clean.length < 3) return;
        for (const [normKey, canonicalTitle] of titleMap.entries()) {
          if (normKey.includes(clean)) {
            matched.add(canonicalTitle);
            break;
          }
        }
      });
    }

    if (matched.size === 0) return false;
    aiSelectedChapters = new Set(Array.from(matched).slice(0, AI_MAX_CHAPTERS));
    return true;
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

  function applyServerQuota(rawQuota, rawWallet) {
    if (rawWallet && typeof rawWallet === 'object') {
      aiWallet = {
        paperCredits: Math.max(0, Math.floor(Number(rawWallet.paperCredits) || 0)),
        evalCredits: Math.max(0, Math.floor(Number(rawWallet.evalCredits) || 0))
      };
    }
    if (!rawQuota || typeof rawQuota !== 'object') {
      renderAiStudio();
      return;
    }
    const limit = Number.isFinite(Number(rawQuota.limit)) ? Number(rawQuota.limit) : 3;
    const used = Number.isFinite(Number(rawQuota.used)) ? Number(rawQuota.used) : 0;
    const remaining = Number.isFinite(Number(rawQuota.remaining)) ? Number(rawQuota.remaining) : Math.max(0, limit - used);
    const fullLimit = Number.isFinite(Number(rawQuota.fullLimit)) ? Number(rawQuota.fullLimit) : 1;
    const fullUsed = Number.isFinite(Number(rawQuota.fullUsed)) ? Number(rawQuota.fullUsed) : 0;
    const fullRemaining = Number.isFinite(Number(rawQuota.fullRemaining)) ? Number(rawQuota.fullRemaining) : Math.max(0, fullLimit - fullUsed);
    const retrySec = Number.isFinite(Number(rawQuota.retryAfterSeconds)) ? Math.max(0, Math.ceil(Number(rawQuota.retryAfterSeconds))) : 0;

    if (Number.isFinite(Number(rawQuota.paperCredits))) {
      aiWallet.paperCredits = Math.max(0, Math.floor(Number(rawQuota.paperCredits)));
    }
    if (Number.isFinite(Number(rawQuota.evalCredits))) {
      aiWallet.evalCredits = Math.max(0, Math.floor(Number(rawQuota.evalCredits)));
    }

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

    if (aiQuota.fullRemaining <= 0 && aiWallet.paperCredits <= 0 && aiMarks === 80) {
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
      aiSubjectId = subjects[0].subjectId;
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
    syncUrlAndPrepLink();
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

    const maxSelectable = Math.min(AI_MAX_CHAPTERS, subj.chapters.length);
    if (countBadge) {
      countBadge.textContent = `${aiSelectedChapters.size} / ${maxSelectable} selected`;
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
        dot.title = st === 'doubtful' ? 'Marked Doubtful in Prep Tracker' : 'Marked Revision Needed in Prep Tracker';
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
    const hasPackCredits = signedIn && aiWallet.paperCredits > 0;
    const fullExhausted = signedIn && aiQuota.fullRemaining <= 0 && !hasPackCredits;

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
      if (signedIn && aiQuota.fullRemaining <= 0 && hasPackCredits) {
        sub80.textContent = 'Uses 1 Pack Credit';
      } else if (fullExhausted) {
        sub80.textContent = '1/1 Daily Slot Used';
      } else {
        sub80.textContent = 'Full ICSE Board';
      }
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
      title.textContent = `${item.subject} \u2014 ${item.marks} Marks`;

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

  function renderPapersStarterPackCard() {
    const signedIn = Boolean(core().state.user);
    const packCard = document.getElementById('papersStarterPackCard');
    const walletBadge = document.getElementById('papersStarterWalletBadge');
    const buyBtn = document.getElementById('papersStarterBuyBtn');
    const statusNote = document.getElementById('papersStarterStatusNote');

    if (walletBadge) {
      walletBadge.classList.toggle('hidden', !signedIn);
      if (signedIn) {
        walletBadge.textContent = `Pack Balance: ${aiWallet.paperCredits} papers \u2022 ${aiWallet.evalCredits} checks`;
      }
    }

    const freeExhausted = signedIn && (aiQuota.remaining <= 0 || aiQuota.globalExhausted || (aiMarks === 80 && aiQuota.fullRemaining <= 0));
    if (packCard) {
      packCard.classList.toggle('starter-pack-card--highlight', Boolean(freeExhausted && aiWallet.paperCredits <= 0));
    }

    if (buyBtn) {
      if (!signedIn) {
        buyBtn.disabled = false;
        buyBtn.textContent = 'Sign in to Unlock \u2014 \u20B947';
      } else if (!aiCheckoutEnabled) {
        buyBtn.disabled = true;
        buyBtn.textContent = 'UPI Checkout Launching Soon';
      } else {
        buyBtn.disabled = aiBillingRedirecting;
        buyBtn.textContent = aiBillingRedirecting
          ? 'Opening Razorpay UPI...'
          : 'Unlock Starter Pack \u2014 \u20B947 (UPI)';
      }
    }

    if (statusNote) {
      statusNote.textContent = !signedIn || aiCheckoutEnabled
        ? 'Instant UPI activation \u00B7 Credits never expire'
        : 'Free daily quota stays free \u00B7 Paid UPI top-ups activating soon';
    }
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
    renderPapersStarterPackCard();
    if (!signedIn) return;

    const cooldownRem = getRemainingCooldownSeconds();
    const hasPackCredits = aiWallet.paperCredits > 0;
    const packSuffix = hasPackCredits ? ` \u2022 Pack: ${aiWallet.paperCredits}` : '';

    if (quotaPill) {
      if (aiQuota.globalExhausted) {
        quotaPill.textContent = hasPackCredits
          ? `Free daily pool full${packSuffix} papers left`
          : "Today's free AI pool is full \u2022 Cached papers unlimited";
      } else {
        quotaPill.textContent = `${aiQuota.remaining}/${aiQuota.limit} fresh papers left today \u2022 ${aiQuota.fullRemaining} full 80-mark left${packSuffix}`;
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
      if (aiQuota.globalExhausted && !hasPackCredits) {
        quotaHint.textContent = "Today's site-wide 300/day free fresh pool is full (resets midnight IST). Cached topic sets remain unlimited.";
      } else if (aiQuota.remaining <= 0 && !hasPackCredits) {
        quotaHint.textContent = 'Daily limit of 3 fresh papers reached (resets midnight IST). Matching cached topic sets remain unlimited!';
      } else if (aiQuota.fullRemaining <= 0 && !hasPackCredits) {
        quotaHint.textContent = '1/1 daily fresh 80-mark slot used (resets midnight IST). 20 & 40-mark fresh papers and recent papers remain available.';
      } else if (hasPackCredits) {
        quotaHint.textContent = 'Free daily slots are used first; Starter Pack paper credits unlock extra fresh & 80-mark papers anytime.';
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
      const freeSlotBlocked =
        aiQuota.globalExhausted ||
        aiQuota.remaining <= 0 ||
        (aiMarks === 80 && aiQuota.fullRemaining <= 0);
      const freshBlocked =
        aiGenerating ||
        noChapters ||
        cooldownRem > 0 ||
        (freeSlotBlocked && !hasPackCredits);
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
      aiWallet = { paperCredits: 0, evalCredits: 0 };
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
      const [res, billingRes] = await Promise.all([
        fetch('/api/ai-paper', {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json'
          }
        }),
        fetch('/api/billing/status', {
          method: 'GET',
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: 'application/json'
          }
        }).catch(() => null)
      ]);

      if (billingRes && billingRes.ok) {
        const bData = await billingRes.json().catch(() => ({}));
        aiCheckoutEnabled = Boolean(bData && bData.checkoutEnabled);
        if (bData && bData.wallet) {
          aiWallet = {
            paperCredits: Math.max(0, Math.floor(Number(bData.wallet.paperCredits) || 0)),
            evalCredits: Math.max(0, Math.floor(Number(bData.wallet.evalCredits) || 0))
          };
        }
      }

      if (!res.ok) {
        renderAiQuotaAndControls();
        return;
      }
      const data = await res.json();
      aiHydratedUserId = c.state.user.id;
      if (Array.isArray(data.recentPapers)) {
        aiRecentPapers = data.recentPapers;
      }
      if (data.quota) {
        applyServerQuota(data.quota, data.wallet);
      } else {
        renderAiQuotaAndControls();
      }
    } catch (_) {
      renderAiQuotaAndControls();
    }
  }

  async function handlePapersStarterPackPurchase() {
    const c = core();
    if (!c.state.user) {
      c.signInWithGoogle();
      return;
    }
    if (!aiCheckoutEnabled || aiBillingRedirecting) return;

    const token = await getVerifiedAccessToken();
    if (!token) {
      c.showToast('Please sign in again to continue', 'amber');
      return;
    }

    aiBillingRedirecting = true;
    renderPapersStarterPackCard();

    try {
      const res = await fetch('/api/billing/create-link', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({ packId: 'starter_47', returnPath: '/papers' })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.checkoutUrl) {
        c.showToast((data && data.error) || 'UPI checkout is activating soon', 'amber');
        aiBillingRedirecting = false;
        renderPapersStarterPackCard();
        return;
      }
      window.location.href = data.checkoutUrl;
    } catch (_) {
      c.showToast('Unable to reach payment service right now', 'amber');
      aiBillingRedirecting = false;
      renderPapersStarterPackCard();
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
   * Strips any redundant mark totals from section subtitle (e.g. "(40 Marks)" or "[40 Marks]")
   * so mark totals never print twice under SECTION A (40 Marks).
   */
  function cleanSectionSubtitle(rawSubtitle) {
    return String(rawSubtitle || '')
      .replace(/\s*[\(\[]\s*\d+\s*marks?\s*[\)\]]\s*/gi, ' ')
      .replace(/\s*[-–—:]?\s*\d+\s*marks?\s*$/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * Renders selected chapters cleanly:
   * - If all chapters of the subject are selected, displays "Full Syllabus (All N Chapters)"
   * - Otherwise displays a compact pill strip (up to 6 pills + "+K more" summary pill if needed)
   */
  function buildChaptersSummaryElement(paper) {
    const wrap = document.createElement('div');
    wrap.className = 'paper-chapters-summary';

    const chaptersArr = Array.isArray(paper.chapters) ? paper.chapters.filter(Boolean) : [];
    const matchedSubj = findSubjectByDisplayName(paper.subject) || getAiSubjectRecord(aiSubjectId);
    const totalSubjectChapters = matchedSubj && Array.isArray(matchedSubj.chapters)
      ? matchedSubj.chapters.length
      : 0;

    if (totalSubjectChapters > 0 && chaptersArr.length >= totalSubjectChapters) {
      const pill = document.createElement('span');
      pill.className = 'paper-chapter-pill paper-chapter-pill--full';
      pill.textContent = `Full Syllabus (All ${chaptersArr.length} Chapters)`;
      wrap.appendChild(pill);
      return wrap;
    }

    if (totalSubjectChapters > AI_MAX_CHAPTERS && chaptersArr.length >= AI_MAX_CHAPTERS) {
      const pill = document.createElement('span');
      pill.className = 'paper-chapter-pill paper-chapter-pill--full';
      pill.textContent = `Broad Syllabus Scope (${chaptersArr.length} Chapters Selected)`;
      wrap.appendChild(pill);
      return wrap;
    }

    const MAX_VISIBLE_PILLS = 6;
    const shown = chaptersArr.slice(0, MAX_VISIBLE_PILLS);
    shown.forEach(chTitle => {
      const pill = document.createElement('span');
      pill.className = 'paper-chapter-pill';
      pill.textContent = String(chTitle);
      wrap.appendChild(pill);
    });

    if (chaptersArr.length > MAX_VISIBLE_PILLS) {
      const more = document.createElement('span');
      more.className = 'paper-chapter-pill paper-chapter-pill--more';
      const extraCount = chaptersArr.length - MAX_VISIBLE_PILLS;
      more.textContent = `+${extraCount} more chapter${extraCount === 1 ? '' : 's'}`;
      more.title = chaptersArr.slice(MAX_VISIBLE_PILLS).join(', ');
      wrap.appendChild(more);
    }

    return wrap;
  }

  /**
   * Renders a CISCE Question Paper into #aiPaperSheet using 100% XSS-safe
   * document.createElement + textContent calls (ZERO innerHTML on AI strings).
   */
  function renderGeneratedPaper(paper, meta = {}) {
    const resultSection = document.getElementById('aiPaperResultSection');
    const sheet = document.getElementById('aiPaperSheet');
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
      } else if (meta.billingSource === 'paid') {
        sourceBadge.textContent = 'Starter Pack Credit \u2022 Fresh CISCE Paper';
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
    header.className = 'paper-header';

    const boardEyebrow = document.createElement('div');
    boardEyebrow.className = 'paper-board-eyebrow';
    boardEyebrow.textContent = 'INDIAN CERTIFICATE OF SECONDARY EDUCATION (CLASS X)';

    const titleEl = document.createElement('h2');
    titleEl.className = 'paper-title';
    titleEl.textContent = String(paper.title || `ICSE Class X \u2014 ${paper.subject || 'Practice'} Paper`);

    const chaptersEl = buildChaptersSummaryElement(paper);

    const metaRow = document.createElement('div');
    metaRow.className = 'paper-meta-row';

    const maxMarksSpan = document.createElement('span');
    maxMarksSpan.className = 'paper-meta-item';
    maxMarksSpan.textContent = `Maximum Marks: ${paper.maxMarks}`;

    const timeAllowedSpan = document.createElement('span');
    timeAllowedSpan.className = 'paper-meta-item';
    timeAllowedSpan.textContent = `Time Allowed: ${formatDurationLabel(paper.durationMinutes)}`;

    metaRow.appendChild(maxMarksSpan);
    metaRow.appendChild(timeAllowedSpan);

    header.appendChild(boardEyebrow);
    header.appendChild(titleEl);
    header.appendChild(chaptersEl);
    header.appendChild(metaRow);
    sheet.appendChild(header);

    // 2. General Instructions Box
    if (Array.isArray(paper.generalInstructions) && paper.generalInstructions.length > 0) {
      const instBox = document.createElement('section');
      instBox.className = 'paper-instructions';

      const instHeading = document.createElement('div');
      instHeading.className = 'paper-instructions-title';
      instHeading.textContent = 'General Instructions:';
      instBox.appendChild(instHeading);

      const ul = document.createElement('ul');
      ul.className = 'paper-instructions-list';
      paper.generalInstructions.forEach(line => {
        const cleanedLine = String(line || '').trim();
        if (!cleanedLine) return;
        const li = document.createElement('li');
        li.textContent = cleanedLine;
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
      secEl.className = 'paper-section';

      const secHeader = document.createElement('div');
      secHeader.className = 'paper-section-header';

      const secNameRaw = String(sec.name || 'Section')
        .replace(/\s*[\(\[]\s*\d+\s*marks?\s*[\)\]]\s*/gi, '')
        .trim();
      const secTitle = document.createElement('h3');
      secTitle.className = 'paper-section-name';
      secTitle.textContent = `${secNameRaw.toUpperCase()} (${sec.marks} Marks)`;
      secHeader.appendChild(secTitle);

      const cleanSub = cleanSectionSubtitle(sec.subtitle);
      if (cleanSub) {
        const secSub = document.createElement('div');
        secSub.className = 'paper-section-subtitle';
        secSub.textContent = cleanSub;
        secHeader.appendChild(secSub);
      }
      secEl.appendChild(secHeader);

      const questions = Array.isArray(sec.questions) ? sec.questions : [];
      questions.forEach(q => {
        const qBlock = document.createElement('div');
        qBlock.className = 'paper-question';

        // 2-column question header: [1fr title/stem | auto marks]
        const qHead = document.createElement('div');
        qHead.className = 'paper-question-head';

        const qLeft = document.createElement('div');
        qLeft.className = 'paper-question-title-wrap';
        const qNum = document.createElement('span');
        qNum.className = 'paper-question-number';
        qNum.textContent = String(q.number || 'Question');
        qLeft.appendChild(qNum);

        if (q.stem) {
          const qStem = document.createElement('span');
          qStem.className = 'paper-question-stem';
          qStem.textContent = ` \u2014 ${String(q.stem)}`;
          qLeft.appendChild(qStem);
        }

        const qTotalMarks = document.createElement('span');
        qTotalMarks.className = 'paper-marks-badge paper-marks-badge--question';
        qTotalMarks.textContent = `[${q.marks}]`;

        qHead.appendChild(qLeft);
        qHead.appendChild(qTotalMarks);
        qBlock.appendChild(qHead);

        const subpartsList = document.createElement('div');
        subpartsList.className = 'paper-subparts';

        const markingEntries = [];
        const subparts = Array.isArray(q.subparts) ? q.subparts : [];

        subparts.forEach(sp => {
          const spRow = document.createElement('div');
          spRow.className = 'paper-subpart';

          // 2-column grid (1fr auto) on prompt line so [1] / [3] sits right-aligned
          // on the SAME top line as the question/subpart, NEVER below MCQ options
          const spTopRow = document.createElement('div');
          spTopRow.className = 'paper-subpart-top';

          const spLead = document.createElement('div');
          spLead.className = 'paper-subpart-lead';

          const spLabel = document.createElement('span');
          spLabel.className = 'paper-subpart-label';
          spLabel.textContent = String(sp.label || '');

          const spPrompt = document.createElement('p');
          spPrompt.className = 'paper-subpart-prompt';
          spPrompt.textContent = String(sp.prompt || '');

          spLead.appendChild(spLabel);
          spLead.appendChild(spPrompt);

          const spMarks = document.createElement('span');
          spMarks.className = 'paper-marks-badge';
          spMarks.textContent = `[${sp.marks}]`;

          spTopRow.appendChild(spLead);
          spTopRow.appendChild(spMarks);
          spRow.appendChild(spTopRow);

          if (Array.isArray(sp.options) && sp.options.length > 0) {
            const optsGrid = document.createElement('div');
            optsGrid.className = 'paper-options-grid';
            sp.options.forEach(optStr => {
              const optItem = document.createElement('div');
              optItem.className = 'paper-option-item';
              optItem.textContent = String(optStr);
              optsGrid.appendChild(optItem);
            });
            spRow.appendChild(optsGrid);
          }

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
          revealWrap.className = 'paper-solution-controls ai-no-print';
          revealWrap.setAttribute('data-print-hide', '');

          const revealBtn = document.createElement('button');
          revealBtn.type = 'button';
          revealBtn.className = 'paper-reveal-btn lg-spring';
          revealBtn.setAttribute('aria-expanded', 'false');
          revealBtn.textContent = 'Reveal Marking Scheme';
          revealWrap.appendChild(revealBtn);
          qBlock.appendChild(revealWrap);

          const schemeBox = document.createElement('div');
          schemeBox.className = 'paper-marking-scheme is-collapsed';

          const schemeHeading = document.createElement('div');
          schemeHeading.className = 'paper-marking-title';
          schemeHeading.textContent = `CISCE Examiner Marking Scheme \u2014 ${String(q.number || 'Question')}`;
          schemeBox.appendChild(schemeHeading);

          const schemeList = document.createElement('div');
          schemeList.className = 'paper-marking-list';
          markingEntries.forEach(entry => {
            const itemRow = document.createElement('div');
            itemRow.className = 'paper-marking-row';

            const itemLbl = document.createElement('span');
            itemLbl.className = 'paper-marking-label';
            itemLbl.textContent = `${entry.label} [${entry.marks}]`;

            const itemText = document.createElement('span');
            itemText.className = 'paper-marking-text';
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
              toggleAllBtn.textContent = aiAllSolutionsVisible
                ? 'Hide All Marking Schemes'
                : 'Show All Marking Schemes';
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
      toggleAllBtn.textContent = aiAllSolutionsVisible
        ? 'Hide All Marking Schemes'
        : 'Show All Marking Schemes';
      toggleAllBtn.onclick = () => {
        aiAllSolutionsVisible = !aiAllSolutionsVisible;
        questionToggleControllers.forEach(ctrl => ctrl.setOpen(aiAllSolutionsVisible));
        toggleAllBtn.textContent = aiAllSolutionsVisible
          ? 'Hide All Marking Schemes'
          : 'Show All Marking Schemes';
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
        applyServerQuota(data.quota, data.wallet);
      }

      if (!res.ok) {
        if (res.status === 429 && data && data.retryAfterSeconds) {
          startAiCooldownTicker(data.retryAfterSeconds);
        }
        const refundNote = data && data.creditRefunded ? ' (Your Starter Pack credit was automatically refunded.)' : '';
        showAiError(((data && data.error) || 'Could not generate test paper right now. Please try again.') + refundNote);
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

      renderGeneratedPaper(data.paper, {
        cached: Boolean(data.cached),
        fromRecent: false,
        billingSource: data.billingSource || 'free'
      });
      c.showToast(
        data.cached
          ? 'Loaded cached CISCE paper (0 quota used)'
          : (data.billingSource === 'paid'
              ? 'Generated fresh CISCE paper (1 Starter Pack credit used)'
              : 'Generated fresh CISCE practice paper'),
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

  function buildCleanPrintTitle(paper) {
    const rawSubj = String((paper && paper.subject) || 'Practice')
      .replace(/[^A-Za-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'Subject';
    const marks = Number((paper && paper.maxMarks) || 40);
    return `ICSE-Class-X-${rawSubj}-${marks}-Marks`;
  }

  function triggerAiPaperPrint() {
    if (!aiCurrentPaper) return;
    const sheet = document.getElementById('aiPaperSheet');
    const includeCheckbox = document.getElementById('aiPaperIncludeMarkingCheckbox');
    if (sheet && includeCheckbox) {
      sheet.classList.toggle('print-include-solutions', Boolean(includeCheckbox.checked));
    }

    const originalTitle = document.title;
    document.title = buildCleanPrintTitle(aiCurrentPaper);
    document.body.classList.add('is-printing-paper');

    let restored = false;
    const restoreAfterPrint = () => {
      if (restored) return;
      restored = true;
      document.body.classList.remove('is-printing-paper');
      document.title = originalTitle;
      window.removeEventListener('afterprint', restoreAfterPrint);
    };

    window.addEventListener('afterprint', restoreAfterPrint);
    window.print();
    setTimeout(restoreAfterPrint, 2500);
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
          c.showToast('No chapters marked Doubtful or Revision Needed in Prep Tracker yet', 'amber');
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
        const sheet = document.getElementById('aiPaperSheet');
        if (sheet) {
          sheet.classList.toggle('print-include-solutions', Boolean(includeCheckbox.checked));
        }
      });
    }

    const printBtn = document.getElementById('aiPaperPrintBtn');
    if (printBtn) {
      printBtn.addEventListener('click', triggerAiPaperPrint);
    }

    const packBuyBtn = document.getElementById('papersStarterBuyBtn');
    if (packBuyBtn) {
      packBuyBtn.addEventListener('click', handlePapersStarterPackPurchase);
    }

    c.onAuthChange(() => {
      showAiError('');
      hydrateAiQuotaAndHistory(false);
    });
  }

  document.addEventListener('DOMContentLoaded', async () => {
    const c = core();
    c.initPage('papers');
    if (window.PodhaChat) window.PodhaChat.init();

    const params = new URLSearchParams(window.location.search);
    if (params.get('subject')) {
      aiSubjectId = params.get('subject');
    }
    const rawChaptersParam = params.get('chapters') || '';
    const paymentSuccess = params.get('payment') === 'success';
    if (paymentSuccess) {
      try {
        const cleanUrl = new URL(window.location.href);
        cleanUrl.searchParams.delete('payment');
        cleanUrl.searchParams.delete('razorpay_payment_id');
        cleanUrl.searchParams.delete('razorpay_payment_link_id');
        cleanUrl.searchParams.delete('razorpay_payment_link_reference_id');
        cleanUrl.searchParams.delete('razorpay_payment_link_status');
        cleanUrl.searchParams.delete('razorpay_signature');
        window.history.replaceState({}, document.title, cleanUrl.pathname + (cleanUrl.search || ''));
      } catch (_) {}
    }

    initAiPaperStudioControls();
    c.onDataChange(() => {
      renderAiStudio();
    });

    await c.loadSyllabus();
    const subjects = getAiSubjectList();
    if (subjects.length > 0) {
      if (!subjects.some(s => s.subjectId === aiSubjectId)) {
        const byName = findSubjectByDisplayName(aiSubjectId);
        aiSubjectId = byName ? byName.subjectId : subjects[0].subjectId;
      }
    }
    const activeSubjRecord = getAiSubjectRecord(aiSubjectId);
    if (!applyChaptersFromUrlParam(rawChaptersParam, activeSubjRecord)) {
      setDefaultChaptersForAiSubject(activeSubjRecord);
    }
    renderAiStudio();

    if (c.state.user) {
      await hydrateAiQuotaAndHistory(true);
    }

    if (paymentSuccess) {
      c.showToast('Payment completed! Syncing your Board Starter Pack credits...', 'emerald');
      setTimeout(() => {
        if (c.state.user) hydrateAiQuotaAndHistory(true);
      }, 2400);
    }
  });
})();
