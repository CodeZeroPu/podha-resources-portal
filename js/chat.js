/**
 * PoDha ICSE — Modern Study Chat Rail & Mobile Full-Viewport Sheet (window.PodhaChat)
 * - Fixes mobile bottom-nav & soft-keyboard overlap via root-level z-index (100), body lock,
 *   and live window.visualViewport height/offset tracking
 * - Modern 3-zone layout: Header + Grouped Feed (3-min sender collapse & Date Dividers) + Auto-growing Textarea
 * - Interactive messaging: Reply/Quote with jump-to-original, 6-emoji Reactions, Edit/Delete own messages,
 *   Copy, floating "↓ New messages" pill, and safe internal icse-podha.pages.dev link rendering
 * - Preserves 2-step inline Moderator Mute/Unmute & Delete controls
 * - Gracefully degrades if Supabase additive chat migration is not yet applied
 * - 100% XSS-safe DOM builder (document.createElement + textContent ONLY)
 */
(function (global) {
  'use strict';

  const ALLOWED_ROOMS = ['general', 'maths', 'physics', 'chemistry', 'other'];
  const ALLOWED_REACTIONS = ['👍', '❤️', '🔥', '😂', '🙏', '💯'];
  const GROUP_WINDOW_MS = 3 * 60 * 1000; // Collapse consecutive messages from same sender within 3 minutes
  const INTERNAL_CANONICAL_HOST = 'icse-podha.pages.dev';

  const EXTENDED_SELECT = 'id, room, user_id, author_name, author_role, body, created_at, reply_to_id, reply_preview, reactions, edited_at';
  const BASE_SELECT = 'id, room, user_id, author_name, author_role, body, created_at';

  let activeRoom = 'general';
  let activeChannel = null;
  let switchToken = 0;
  let messageIds = new Set();
  let messagesState = [];
  let mutedUserIds = new Set();
  let slowModeUntil = 0;
  let slowModeTimer = null;
  let pendingMuteKey = null;
  let initialized = false;

  // Extended schema & interactive UI state
  let extendedSchemaSupported = null; // null = untried, true = migrated, false = base fallback
  let activeReplyTarget = null;       // { id, authorName, snippet }
  let activeEditTarget = null;        // { id, originalBody }
  let openReactionPickerMsgId = null;
  let activeMobileActionMsgId = null;
  let unreadBelowCount = 0;
  let savedMobileScrollY = 0;
  let visualViewportBound = false;

  // Fallback client-session stores when migration hasn't been executed yet
  const localReactionsFallback = new Map();
  const localReplyFallback = new Map();
  const localEditFallback = new Map();

  function core() {
    return global.PodhaCore;
  }

  function isMobileViewport() {
    return typeof global.innerWidth === 'number' && global.innerWidth < 768;
  }

  function isOpen() {
    const drawer = document.getElementById('studyChatDrawer');
    return Boolean(drawer && !drawer.classList.contains('hidden'));
  }

  function isMissingColumnError(err) {
    if (!err) return false;
    const code = String(err.code || '');
    const msg = String(err.message || err.details || '');
    return code === '42703' || code === 'PGRST204' || /column .* does not exist|could not find .* column|schema cache/i.test(msg);
  }

  function setConnectionBadge(status) {
    const dot = document.getElementById('chatConnectionDot');
    const text = document.getElementById('chatConnectionText');
    if (!dot || !text) return;
    if (status === 'live') {
      dot.className = 'w-1.5 h-1.5 rounded-full bg-[#14b8a6] shrink-0';
      text.textContent = `#${activeRoom} · Live`;
    } else if (status === 'connecting') {
      dot.className = 'w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0';
      text.textContent = `#${activeRoom} · Connecting`;
    } else {
      dot.className = 'w-1.5 h-1.5 rounded-full bg-[#6d7572] shrink-0';
      text.textContent = 'Offline';
    }
  }

  function updateToggleUiState(openState) {
    const btn = document.getElementById('openChatHeaderBtn');
    const unreadDot = document.getElementById('chatUnreadDot');
    if (btn) {
      btn.setAttribute('aria-expanded', String(Boolean(openState)));
      btn.classList.toggle('lg-pill-active', Boolean(openState));
      btn.classList.toggle('btn-ink-secondary', !openState);
    }
    if (openState && unreadDot) {
      unreadDot.classList.add('hidden');
    }
  }

  function updateComposerState() {
    const c = core();
    const guestEl = document.getElementById('chatComposerGuest');
    const mutedEl = document.getElementById('chatComposerMuted');
    const activeEl = document.getElementById('chatComposerActive');
    const signedIn = Boolean(c && c.state.user);
    const isMuted = Boolean(c && c.state.profile && c.state.profile.is_muted);

    if (guestEl) guestEl.classList.toggle('hidden', signedIn);
    if (mutedEl) mutedEl.classList.toggle('hidden', !signedIn || !isMuted);
    if (activeEl) activeEl.classList.toggle('hidden', !signedIn || isMuted);
  }

  // ==========================================================================
  // MOBILE VISUAL VIEWPORT & KEYBOARD SYNC (Android Chrome + iOS Safari)
  // ==========================================================================
  function syncMobileVisualViewport() {
    const drawer = document.getElementById('studyChatDrawer');
    if (!drawer) return;

    if (!isOpen() || !isMobileViewport()) {
      drawer.classList.remove('chat-sheet-mobile-active');
      drawer.style.removeProperty('--chat-vv-height');
      drawer.style.removeProperty('--chat-vv-top');
      delete drawer.dataset.keyboardOpen;
      return;
    }

    drawer.classList.add('chat-sheet-mobile-active');
    const vv = global.visualViewport;
    if (vv) {
      const h = Math.max(220, Math.round(vv.height));
      const top = Math.max(0, Math.round(vv.offsetTop));
      drawer.style.setProperty('--chat-vv-height', `${h}px`);
      drawer.style.setProperty('--chat-vv-top', `${top}px`);

      const layoutH = global.innerHeight || h;
      const kbOpen = (layoutH - h) > 95;
      const wasKbOpen = drawer.dataset.keyboardOpen === 'true';
      drawer.dataset.keyboardOpen = String(kbOpen);

      if (kbOpen && !wasKbOpen) {
        const inp = document.getElementById('chatMessageInput');
        if (document.activeElement === inp || isNearBottom()) {
          requestAnimationFrame(() => scrollToBottom(false));
        }
      }
    }
  }

  function bindVisualViewportListeners() {
    if (visualViewportBound || typeof global.addEventListener !== 'function') return;
    visualViewportBound = true;
    if (global.visualViewport) {
      global.visualViewport.addEventListener('resize', syncMobileVisualViewport, { passive: true });
      global.visualViewport.addEventListener('scroll', syncMobileVisualViewport, { passive: true });
    }
    global.addEventListener('resize', () => {
      if (!isOpen()) return;
      if (!isMobileViewport()) {
        document.body.classList.remove('chat-mobile-open', 'overflow-hidden');
        const backdrop = document.getElementById('studyChatBackdrop');
        if (backdrop) backdrop.classList.add('hidden');
      } else {
        document.body.classList.add('chat-mobile-open', 'overflow-hidden');
      }
      syncMobileVisualViewport();
    }, { passive: true });
  }

  // ==========================================================================
  // PROGRESSIVE DOM UPGRADE (Textarea, Context Bar & Jump-to-Bottom Pill)
  // ==========================================================================
  function autoResizeComposerTextarea(el) {
    if (!el || el.tagName.toLowerCase() !== 'textarea') return;
    el.style.height = 'auto';
    const nextH = Math.min(104, Math.max(40, el.scrollHeight));
    el.style.height = `${nextH}px`;
  }

  function ensureModernChatDom() {
    if (typeof document === 'undefined') return;
    const drawer = document.getElementById('studyChatDrawer');
    if (!drawer || drawer.dataset.modernUpgraded === 'true') return;
    drawer.dataset.modernUpgraded = 'true';

    // 1. Floating "↓ New messages" pill anchored above the composer
    const feedContainer = document.getElementById('chatMessagesContainer');
    if (feedContainer && !document.getElementById('chatJumpBottomBtn')) {
      const jumpBtn = document.createElement('button');
      jumpBtn.type = 'button';
      jumpBtn.id = 'chatJumpBottomBtn';
      jumpBtn.className = 'hidden chat-jump-pill lg-spring';

      const jumpDot = document.createElement('span');
      jumpDot.id = 'chatJumpBottomDot';
      jumpDot.className = 'hidden w-1.5 h-1.5 rounded-full bg-[#14b8a6] shrink-0';

      const jumpLabel = document.createElement('span');
      jumpLabel.id = 'chatJumpBottomLabel';
      jumpLabel.textContent = '↓ Latest';

      jumpBtn.appendChild(jumpDot);
      jumpBtn.appendChild(jumpLabel);
      jumpBtn.addEventListener('click', () => {
        unreadBelowCount = 0;
        scrollToBottom(true);
        updateJumpPillState();
      });

      feedContainer.insertAdjacentElement('afterend', jumpBtn);
      feedContainer.addEventListener('scroll', () => {
        if (isNearBottom()) {
          unreadBelowCount = 0;
        }
        updateJumpPillState();
      }, { passive: true });
    }

    // 2. Reply / Edit context preview bar above composer input
    const activeComposer = document.getElementById('chatComposerActive');
    if (activeComposer && !document.getElementById('chatContextBar')) {
      const ctxBar = document.createElement('div');
      ctxBar.id = 'chatContextBar';
      ctxBar.className = 'hidden chat-context-bar';

      const ctxTextWrap = document.createElement('div');
      ctxTextWrap.className = 'min-w-0 flex-1';

      const ctxTitle = document.createElement('div');
      ctxTitle.id = 'chatContextTitle';
      ctxTitle.className = 'text-[10.5px] font-bold text-[#2dd4bf] truncate';

      const ctxSnippet = document.createElement('div');
      ctxSnippet.id = 'chatContextSnippet';
      ctxSnippet.className = 'text-[11px] text-[#a1a7a5] truncate';

      ctxTextWrap.appendChild(ctxTitle);
      ctxTextWrap.appendChild(ctxSnippet);

      const ctxCancel = document.createElement('button');
      ctxCancel.type = 'button';
      ctxCancel.id = 'chatContextCancelBtn';
      ctxCancel.className = 'w-6 h-6 rounded-lg hover:bg-white/10 text-[#a1a7a5] hover:text-white flex items-center justify-center shrink-0 text-sm leading-none';
      ctxCancel.setAttribute('aria-label', 'Cancel reply or edit');
      ctxCancel.textContent = '×';
      ctxCancel.addEventListener('click', clearComposerContext);

      ctxBar.appendChild(ctxTextWrap);
      ctxBar.appendChild(ctxCancel);
      activeComposer.insertBefore(ctxBar, activeComposer.firstChild);
    }

    // 3. Upgrade single-line <input id="chatMessageInput"> to auto-growing <textarea>
    const existingInput = document.getElementById('chatMessageInput');
    if (existingInput && existingInput.tagName.toLowerCase() !== 'textarea') {
      const ta = document.createElement('textarea');
      ta.id = 'chatMessageInput';
      ta.rows = 1;
      ta.maxLength = 300;
      ta.placeholder = existingInput.getAttribute('placeholder') || 'Ask a doubt or share a tip...';
      ta.className = 'chat-composer-textarea flex-1 min-w-0 px-3 py-2.5 rounded-xl obs-input text-sm';
      ta.setAttribute('aria-label', 'Chat message');
      existingInput.parentNode.replaceChild(ta, existingInput);
    } else if (existingInput) {
      existingInput.classList.add('chat-composer-textarea');
    }

    // 4. Ensure close button has >= 44px mobile tap target
    const closeBtn = document.getElementById('closeChatDrawerBtn');
    if (closeBtn) {
      closeBtn.classList.add('min-w-[44px]', 'min-h-[44px]', 'md:min-w-0', 'md:min-h-0');
    }
  }

  // ==========================================================================
  // FORMATTING, SAFE AUTO-LINKING & GROUPING HELPERS
  // ==========================================================================
  function formatClockTime(isoString) {
    const ts = new Date(isoString).getTime();
    if (!Number.isFinite(ts)) return '';
    return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function getCalendarDayKey(isoString) {
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return 'unknown';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function formatDateDividerLabel(isoString) {
    const d = new Date(isoString);
    if (Number.isNaN(d.getTime())) return 'Recent';
    const now = new Date();
    const todayKey = getCalendarDayKey(now.toISOString());
    const yest = new Date(now);
    yest.setDate(now.getDate() - 1);
    const yestKey = getCalendarDayKey(yest.toISOString());
    const msgKey = getCalendarDayKey(isoString);

    if (msgKey === todayKey) return 'Today';
    if (msgKey === yestKey) return 'Yesterday';
    return d.toLocaleDateString([], {
      day: 'numeric',
      month: 'short',
      year: d.getFullYear() !== now.getFullYear() ? 'numeric' : undefined
    });
  }

  function computeInitials(name) {
    const parts = String(name || 'IC').trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return 'IC';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
  }

  /**
   * Safely parses text and converts internal https://icse-podha.pages.dev/... links
   * into real <a> DOM elements using createElement + textContent ONLY (zero innerHTML).
   */
  function appendSafeMessageBody(containerEl, rawBody) {
    const text = String(rawBody || '');
    const urlRegex = /https:\/\/icse-podha\.pages\.dev(?:\/[^\s<>()"']*)?/gi;
    let lastIndex = 0;
    let match;

    while ((match = urlRegex.exec(text)) !== null) {
      const start = match.index;
      // Strip trailing punctuation often typed after links
      let matchedUrl = match[0];
      let trailing = '';
      while (/[.,;:!?]$/.test(matchedUrl)) {
        trailing = matchedUrl.slice(-1) + trailing;
        matchedUrl = matchedUrl.slice(0, -1);
      }

      if (start > lastIndex) {
        containerEl.appendChild(document.createTextNode(text.slice(lastIndex, start)));
      }

      let validInternalHref = null;
      try {
        const parsed = new URL(matchedUrl);
        if (parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === INTERNAL_CANONICAL_HOST) {
          validInternalHref = parsed.href;
        }
      } catch (_) {}

      if (validInternalHref) {
        const link = document.createElement('a');
        link.href = validInternalHref;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        link.className = 'chat-internal-link';
        link.textContent = matchedUrl.replace(/^https:\/\//i, '');
        containerEl.appendChild(link);
      } else {
        containerEl.appendChild(document.createTextNode(matchedUrl));
      }

      if (trailing) {
        containerEl.appendChild(document.createTextNode(trailing));
      }
      lastIndex = start + match[0].length;
    }

    if (lastIndex < text.length) {
      containerEl.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
  }

  function resolveEffectiveReactions(msg) {
    if (msg && msg.reactions && typeof msg.reactions === 'object' && !Array.isArray(msg.reactions)) {
      const hasEntries = Object.keys(msg.reactions).length > 0;
      if (hasEntries || extendedSchemaSupported) return msg.reactions;
    }
    return localReactionsFallback.get(msg.id) || {};
  }

  function resolveReplyMetadata(msg) {
    const replyId = msg.reply_to_id || (localReplyFallback.get(msg.id) && localReplyFallback.get(msg.id).replyToId) || null;
    let preview = (msg.reply_preview && typeof msg.reply_preview === 'object') ? msg.reply_preview : null;
    if (!preview && localReplyFallback.get(msg.id)) {
      preview = localReplyFallback.get(msg.id);
    }
    if (!preview && replyId) {
      const parent = messagesState.find(m => m.id === replyId);
      if (parent) {
        preview = {
          author: parent.author_name || 'Student',
          snippet: String(parent.body || '').slice(0, 110)
        };
      }
    }
    if (!replyId && !preview) return null;
    return {
      replyToId: replyId,
      author: String((preview && preview.author) || 'Message'),
      snippet: String((preview && preview.snippet) || 'Original message')
    };
  }

  function scrollToOriginalMessage(targetMsgId) {
    if (!targetMsgId || typeof document === 'undefined') return;
    const listEl = document.getElementById('chatMessagesList');
    if (!listEl) return;
    const safeId = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(String(targetMsgId)) : String(targetMsgId);
    const el = listEl.querySelector(`[data-msg-id="${safeId}"]`);
    if (!el) {
      const c = core();
      if (c) c.showToast('Original message is older than current view');
      return;
    }
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.classList.remove('chat-msg-highlight');
    void el.offsetWidth;
    el.classList.add('chat-msg-highlight');
    setTimeout(() => el.classList.remove('chat-msg-highlight'), 1600);
  }

  function canGroupWithPrevious(prevMsg, msg) {
    if (!prevMsg || !msg) return false;
    if (!prevMsg.user_id || prevMsg.user_id !== msg.user_id) return false;
    if (resolveReplyMetadata(msg)) return false;
    if (getCalendarDayKey(prevMsg.created_at) !== getCalendarDayKey(msg.created_at)) return false;
    const t1 = new Date(prevMsg.created_at).getTime();
    const t2 = new Date(msg.created_at).getTime();
    if (!Number.isFinite(t1) || !Number.isFinite(t2)) return false;
    return Math.abs(t2 - t1) <= GROUP_WINDOW_MS;
  }

  // ==========================================================================
  // 100% XSS-SAFE MESSAGE DOM BUILDER
  // ==========================================================================
  function buildChatMessageElement(msg, opts = {}) {
    const currentUserId = opts.currentUserId || null;
    const isCurrentUserAdmin = Boolean(opts.isCurrentUserAdmin);
    const isAuthorMuted = Boolean(opts.isAuthorMuted);
    const isConfirmingMute = Boolean(opts.isConfirmingMute);
    const isGrouped = Boolean(opts.isGrouped);
    const isOwn = Boolean(currentUserId && msg.user_id === currentUserId);
    const canDelete = isOwn || isCurrentUserAdmin;
    const canToggleMute = isCurrentUserAdmin && msg.author_role !== 'admin' && !isOwn;
    const canInteractSignedIn = Boolean(currentUserId);

    const wrapper = document.createElement('div');
    wrapper.dataset.msgId = String(msg.id || '');
    wrapper.className = `chat-msg-item ${isGrouped ? 'is-grouped' : 'is-head'} ${isOwn ? 'is-own' : 'is-other'}`;
    if (activeMobileActionMsgId === msg.id) {
      wrapper.classList.add('is-actions-open');
    }

    // Tap message bubble on touch screens to toggle compact action bar cleanly
    wrapper.addEventListener('click', (e) => {
      if (e.target && e.target.closest('button, a')) return;
      if (typeof global.matchMedia === 'function' && global.matchMedia('(hover: none)').matches) {
        activeMobileActionMsgId = activeMobileActionMsgId === msg.id ? null : msg.id;
        openReactionPickerMsgId = null;
        renderMessagesList(false);
      }
    });

    const row = document.createElement('div');
    row.className = 'flex items-start gap-2.5 min-w-0';

    // Avatar column (collapsed into spacer on grouped consecutive messages)
    const avatarCol = document.createElement('div');
    avatarCol.className = 'w-7 shrink-0 flex justify-center';
    if (!isGrouped) {
      const avatar = document.createElement('span');
      avatar.className = isOwn
        ? 'w-7 h-7 rounded-full bg-[#14b8a6]/20 border border-[#14b8a6]/40 text-[#5eead4] text-[10px] font-bold font-mono flex items-center justify-center select-none'
        : 'w-7 h-7 rounded-full bg-white/[0.06] border border-white/12 text-[#d5dad8] text-[10px] font-bold font-mono flex items-center justify-center select-none';
      avatar.textContent = computeInitials(msg.author_name);
      avatarCol.appendChild(avatar);
    }

    const contentCol = document.createElement('div');
    contentCol.className = 'flex-1 min-w-0';

    // Author & timestamp header (shown on group head)
    if (!isGrouped) {
      const header = document.createElement('div');
      header.className = 'flex items-center gap-1.5 mb-1 min-w-0';

      const authorSpan = document.createElement('span');
      authorSpan.className = isOwn
        ? 'text-xs font-bold text-[#5eead4] truncate'
        : 'text-xs font-bold text-[#f4f5f4] truncate';
      authorSpan.textContent = String(msg.author_name || 'ICSE Student');
      header.appendChild(authorSpan);

      if (msg.author_role === 'admin') {
        const modPill = document.createElement('span');
        modPill.className = 'px-1.5 py-0.5 rounded bg-[#14b8a6]/20 text-[#2dd4bf] border border-[#14b8a6]/35 text-[9px] font-bold uppercase tracking-wide shrink-0';
        modPill.textContent = 'MOD';
        header.appendChild(modPill);
      }

      const timeSpan = document.createElement('span');
      timeSpan.className = 'text-[10px] text-[#6d7572] font-mono tabular-nums shrink-0';
      timeSpan.textContent = formatClockTime(msg.created_at);
      header.appendChild(timeSpan);

      contentCol.appendChild(header);
    }

    // Bubble surface
    const bubble = document.createElement('div');
    bubble.className = isOwn ? 'chat-bubble chat-bubble--own' : 'chat-bubble chat-bubble--other';

    // Quoted Reply Preview inside bubble
    const replyMeta = resolveReplyMetadata(msg);
    if (replyMeta) {
      const quoteBtn = document.createElement('button');
      quoteBtn.type = 'button';
      quoteBtn.className = 'chat-reply-quote';
      quoteBtn.addEventListener('click', () => {
        if (replyMeta.replyToId) scrollToOriginalMessage(replyMeta.replyToId);
      });

      const qAuthor = document.createElement('div');
      qAuthor.className = 'text-[10px] font-bold text-[#2dd4bf] truncate';
      qAuthor.textContent = replyMeta.author;

      const qText = document.createElement('div');
      qText.className = 'text-[11px] text-[#a1a7a5] truncate';
      qText.textContent = replyMeta.snippet;

      quoteBtn.appendChild(qAuthor);
      quoteBtn.appendChild(qText);
      bubble.appendChild(quoteBtn);
    }

    // Message Body + subtle (edited) / grouped time suffix
    const bodyEl = document.createElement('p');
    bodyEl.className = 'text-xs sm:text-[13px] text-[#e6e9e8] leading-relaxed whitespace-pre-wrap break-words';
    const effectiveBody = localEditFallback.has(msg.id) ? localEditFallback.get(msg.id) : msg.body;
    appendSafeMessageBody(bodyEl, effectiveBody);

    const isEdited = Boolean(msg.edited_at || localEditFallback.has(msg.id));
    if (isEdited || isGrouped) {
      const metaSuffix = document.createElement('span');
      metaSuffix.className = 'ml-1.5 text-[9.5px] font-mono text-[#6d7572] select-none';
      metaSuffix.textContent = isEdited
        ? (isGrouped ? `${formatClockTime(msg.created_at)} · (edited)` : '(edited)')
        : formatClockTime(msg.created_at);
      bodyEl.appendChild(metaSuffix);
    }

    bubble.appendChild(bodyEl);
    contentCol.appendChild(bubble);

    // Compact Action Toolbar (Hover on desktop / tap-reveal on mobile)
    const actionBar = document.createElement('div');
    actionBar.className = 'chat-action-bar';

    const makeActBtn = (label, extraClass, handler) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `chat-act-btn ${extraClass || ''}`.trim();
      b.textContent = label;
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        handler();
      });
      return b;
    };

    if (canInteractSignedIn && typeof opts.onReply === 'function') {
      actionBar.appendChild(makeActBtn('Reply', '', () => opts.onReply(msg)));
    }

    if (canInteractSignedIn) {
      actionBar.appendChild(makeActBtn('React', '', () => {
        openReactionPickerMsgId = openReactionPickerMsgId === msg.id ? null : msg.id;
        renderMessagesList(false);
      }));
    }

    if (typeof opts.onCopy === 'function') {
      actionBar.appendChild(makeActBtn('Copy', '', () => opts.onCopy(effectiveBody)));
    }

    if (isOwn && typeof opts.onEdit === 'function') {
      actionBar.appendChild(makeActBtn('Edit', '', () => opts.onEdit(msg, effectiveBody)));
    }

    if (canDelete && typeof opts.onDelete === 'function') {
      actionBar.appendChild(makeActBtn('Delete', 'is-danger', () => opts.onDelete(msg.id)));
    }

    if (canToggleMute && typeof opts.onToggleMute === 'function') {
      const muteLabel = isConfirmingMute
        ? (isAuthorMuted ? 'Confirm Unmute' : 'Confirm Mute')
        : (isAuthorMuted ? 'Unmute' : 'Mute');
      const muteCls = isConfirmingMute ? 'is-confirm-danger' : 'is-warn';
      actionBar.appendChild(makeActBtn(muteLabel, muteCls, () => {
        opts.onToggleMute(msg.user_id, msg.author_name, !isAuthorMuted, msg.id);
      }));
    }

    contentCol.appendChild(actionBar);

    // Inline 6-Emoji Reaction Picker Popover
    if (openReactionPickerMsgId === msg.id && canInteractSignedIn) {
      const picker = document.createElement('div');
      picker.className = 'chat-reaction-picker';
      ALLOWED_REACTIONS.forEach(emoji => {
        const eb = document.createElement('button');
        eb.type = 'button';
        eb.className = 'chat-reaction-choice lg-spring';
        eb.textContent = emoji;
        eb.setAttribute('aria-label', `React with ${emoji}`);
        eb.addEventListener('click', (ev) => {
          ev.stopPropagation();
          openReactionPickerMsgId = null;
          if (typeof opts.onToggleReaction === 'function') {
            opts.onToggleReaction(msg.id, emoji);
          }
        });
        picker.appendChild(eb);
      });
      contentCol.appendChild(picker);
    }

    // Interactive Reaction Counter Pills
    const reactionsMap = resolveEffectiveReactions(msg);
    const activeEmojiEntries = ALLOWED_REACTIONS
      .map(em => [em, Array.isArray(reactionsMap[em]) ? reactionsMap[em] : []])
      .filter(([, arr]) => arr.length > 0);

    if (activeEmojiEntries.length > 0) {
      const pillsRow = document.createElement('div');
      pillsRow.className = 'flex flex-wrap items-center gap-1 mt-1';

      activeEmojiEntries.forEach(([emoji, users]) => {
        const mine = Boolean(currentUserId && users.includes(currentUserId));
        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = mine
          ? 'chat-reaction-pill is-mine lg-spring tabular-nums'
          : 'chat-reaction-pill lg-spring tabular-nums';

        const emSpan = document.createElement('span');
        emSpan.textContent = emoji;
        const cntSpan = document.createElement('span');
        cntSpan.textContent = String(users.length);

        pill.appendChild(emSpan);
        pill.appendChild(cntSpan);
        pill.addEventListener('click', (ev) => {
          ev.stopPropagation();
          if (!currentUserId) {
            const c = core();
            if (c) c.showToast('Sign in to react to messages');
            return;
          }
          if (typeof opts.onToggleReaction === 'function') {
            opts.onToggleReaction(msg.id, emoji);
          }
        });
        pillsRow.appendChild(pill);
      });

      contentCol.appendChild(pillsRow);
    }

    row.appendChild(avatarCol);
    row.appendChild(contentCol);
    wrapper.appendChild(row);
    return wrapper;
  }

  // ==========================================================================
  // FEED SCROLLING, JUMP PILL & LIST RENDERER
  // ==========================================================================
  function isNearBottom() {
    const container = document.getElementById('chatMessagesContainer');
    if (!container) return true;
    return (container.scrollHeight - container.scrollTop - container.clientHeight) <= 84;
  }

  function scrollToBottom(smooth = false) {
    const container = document.getElementById('chatMessagesContainer');
    if (!container) return;
    if (smooth && typeof container.scrollTo === 'function') {
      try {
        container.scrollTo({ top: container.scrollHeight, behavior: 'smooth' });
        return;
      } catch (_) {}
    }
    container.scrollTop = container.scrollHeight;
  }

  function updateJumpPillState() {
    const btn = document.getElementById('chatJumpBottomBtn');
    const dot = document.getElementById('chatJumpBottomDot');
    const lbl = document.getElementById('chatJumpBottomLabel');
    if (!btn || !lbl) return;

    if (messagesState.length === 0 || isNearBottom()) {
      btn.classList.add('hidden');
      return;
    }

    btn.classList.remove('hidden');
    if (unreadBelowCount > 0) {
      if (dot) dot.classList.remove('hidden');
      lbl.textContent = unreadBelowCount === 1 ? '↓ 1 new message' : `↓ ${unreadBelowCount} new messages`;
    } else {
      if (dot) dot.classList.add('hidden');
      lbl.textContent = '↓ Jump to latest';
    }
  }

  function buildDateDividerElement(label) {
    const wrap = document.createElement('div');
    wrap.className = 'chat-date-divider';
    const pill = document.createElement('span');
    pill.className = 'chat-date-divider-pill';
    pill.textContent = label;
    wrap.appendChild(pill);
    return wrap;
  }

  function renderMessagesList(forceScroll = false) {
    const listEl = document.getElementById('chatMessagesList');
    const emptyEl = document.getElementById('chatEmptyState');
    if (!listEl) return;

    const shouldScroll = forceScroll || isNearBottom();
    listEl.innerHTML = '';
    if (emptyEl) emptyEl.classList.toggle('hidden', messagesState.length > 0);

    const c = core();
    const currentUserId = c && c.state.user ? c.state.user.id : null;
    const isCurrentUserAdmin = Boolean(c && c.state.profile && c.state.profile.role === 'admin');

    const frag = document.createDocumentFragment();
    let lastDayKey = null;
    let prevMsg = null;

    messagesState.forEach(msg => {
      const dayKey = getCalendarDayKey(msg.created_at);
      if (dayKey !== lastDayKey) {
        frag.appendChild(buildDateDividerElement(formatDateDividerLabel(msg.created_at)));
        lastDayKey = dayKey;
        prevMsg = null;
      }

      const grouped = canGroupWithPrevious(prevMsg, msg);
      const node = buildChatMessageElement(msg, {
        currentUserId,
        isCurrentUserAdmin,
        isGrouped: grouped,
        isAuthorMuted: mutedUserIds.has(msg.user_id),
        isConfirmingMute: pendingMuteKey === `${msg.id}:${msg.user_id}`,
        onReply: startReplyToMessage,
        onEdit: startEditMessage,
        onCopy: copyMessageText,
        onToggleReaction: toggleMessageReaction,
        onDelete: deleteMessage,
        onToggleMute: toggleUserMuteStatus
      });
      frag.appendChild(node);
      prevMsg = msg;
    });

    listEl.appendChild(frag);

    if (shouldScroll) {
      unreadBelowCount = 0;
      scrollToBottom(false);
    }
    updateJumpPillState();
  }

  function upsertRealtimeMessage(msg, forceScroll = false) {
    if (!msg || !msg.id) return;
    const wasNearBottom = isNearBottom();

    if (messageIds.has(msg.id)) {
      messagesState = messagesState.map(m => (m.id === msg.id ? { ...m, ...msg } : m));
      renderMessagesList(false);
      return;
    }

    messageIds.add(msg.id);
    messagesState.push(msg);

    if (!forceScroll && !wasNearBottom) {
      unreadBelowCount += 1;
      renderMessagesList(false);
      const unreadDot = document.getElementById('chatUnreadDot');
      if (!isOpen() && unreadDot) unreadDot.classList.remove('hidden');
      return;
    }

    renderMessagesList(true);
  }

  function removeRealtimeMessage(msgId) {
    if (!msgId) return;
    messageIds.delete(msgId);
    messagesState = messagesState.filter(m => m.id !== msgId);
    if (activeReplyTarget && activeReplyTarget.id === msgId) clearComposerContext();
    if (activeEditTarget && activeEditTarget.id === msgId) clearComposerContext();
    renderMessagesList(false);
  }

  // ==========================================================================
  // COMPOSER ACTIONS: REPLY, EDIT, COPY, REACTION, SEND & MODERATION
  // ==========================================================================
  function syncContextBarUi() {
    const bar = document.getElementById('chatContextBar');
    const titleEl = document.getElementById('chatContextTitle');
    const snippetEl = document.getElementById('chatContextSnippet');
    const sendBtn = document.getElementById('chatSendBtn');
    if (!bar || !titleEl || !snippetEl) return;

    if (activeEditTarget) {
      bar.classList.remove('hidden');
      titleEl.textContent = 'Editing your message';
      snippetEl.textContent = activeEditTarget.originalBody;
      if (sendBtn && Date.now() >= slowModeUntil) sendBtn.textContent = 'Save';
    } else if (activeReplyTarget) {
      bar.classList.remove('hidden');
      titleEl.textContent = `Replying to ${activeReplyTarget.authorName}`;
      snippetEl.textContent = activeReplyTarget.snippet;
      if (sendBtn && Date.now() >= slowModeUntil) sendBtn.textContent = 'Send';
    } else {
      bar.classList.add('hidden');
      if (sendBtn && Date.now() >= slowModeUntil) sendBtn.textContent = 'Send';
    }
  }

  function clearComposerContext() {
    const wasEditing = Boolean(activeEditTarget);
    activeReplyTarget = null;
    activeEditTarget = null;
    syncContextBarUi();

    if (wasEditing) {
      const input = document.getElementById('chatMessageInput');
      if (input) {
        input.value = '';
        autoResizeComposerTextarea(input);
        updateCharacterCounter(0);
      }
    }
  }

  function startReplyToMessage(msg) {
    if (!msg || !msg.id) return;
    activeEditTarget = null;
    activeMobileActionMsgId = null;
    const effectiveBody = localEditFallback.has(msg.id) ? localEditFallback.get(msg.id) : msg.body;
    activeReplyTarget = {
      id: msg.id,
      authorName: String(msg.author_name || 'Student'),
      snippet: String(effectiveBody || '').replace(/\s+/g, ' ').trim().slice(0, 110)
    };
    syncContextBarUi();
    renderMessagesList(false);
    const input = document.getElementById('chatMessageInput');
    if (input) input.focus();
  }

  function startEditMessage(msg, currentBody) {
    if (!msg || !msg.id) return;
    activeReplyTarget = null;
    activeMobileActionMsgId = null;
    const bodyText = String(currentBody !== undefined ? currentBody : (msg.body || ''));
    activeEditTarget = {
      id: msg.id,
      originalBody: bodyText
    };
    syncContextBarUi();
    renderMessagesList(false);

    const input = document.getElementById('chatMessageInput');
    if (input) {
      input.value = bodyText;
      autoResizeComposerTextarea(input);
      updateCharacterCounter(bodyText.length);
      input.focus();
      try { input.setSelectionRange(bodyText.length, bodyText.length); } catch (_) {}
    }
  }

  async function copyMessageText(text) {
    const c = core();
    const str = String(text || '');
    if (!str) return;
    activeMobileActionMsgId = null;
    renderMessagesList(false);

    let copied = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(str);
        copied = true;
      }
    } catch (_) {}

    if (!copied && typeof document !== 'undefined') {
      try {
        const ta = document.createElement('textarea');
        ta.value = str;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        copied = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch (_) {}
    }
    if (copied && c) c.showToast('Message copied');
  }

  function applyOptimisticReaction(msgId, emoji, userId) {
    const target = messagesState.find(m => m.id === msgId);
    if (!target || !userId || !ALLOWED_REACTIONS.includes(emoji)) return null;

    const current = resolveEffectiveReactions(target);
    const next = {};
    Object.keys(current).forEach(k => {
      if (Array.isArray(current[k])) next[k] = current[k].slice();
    });

    const list = Array.isArray(next[emoji]) ? next[emoji] : [];
    const idx = list.indexOf(userId);
    if (idx >= 0) list.splice(idx, 1);
    else list.push(userId);

    if (list.length === 0) delete next[emoji];
    else next[emoji] = list;

    target.reactions = next;
    localReactionsFallback.set(msgId, next);
    renderMessagesList(false);
    return next;
  }

  async function toggleMessageReaction(msgId, emoji) {
    const c = core();
    if (!c || !c.state.supabase || !c.state.user) return;
    if (!ALLOWED_REACTIONS.includes(emoji)) return;

    applyOptimisticReaction(msgId, emoji, c.state.user.id);
    if (extendedSchemaSupported === false) return;

    try {
      const { data, error } = await c.state.supabase.rpc('toggle_chat_reaction', {
        p_message_id: msgId,
        p_emoji: emoji
      });
      if (error) {
        if (/function .* does not exist|schema cache/i.test(String(error.message || ''))) {
          extendedSchemaSupported = false;
          return;
        }
        throw error;
      }
      if (data && typeof data === 'object') {
        const target = messagesState.find(m => m.id === msgId);
        if (target) {
          target.reactions = data;
          renderMessagesList(false);
        }
      }
    } catch (_) {
      // Keep smooth local state if network blips
    }
  }

  function updateCharacterCounter(len) {
    const counter = document.getElementById('chatCharCount');
    if (!counter) return;
    counter.textContent = `${len}/300`;
    counter.classList.toggle('text-amber-300', len >= 240 && len < 290);
    counter.classList.toggle('text-rose-300', len >= 290);
    counter.classList.toggle('opacity-55', len < 200);
  }

  function startSlowModeCountdown(seconds = 4) {
    slowModeUntil = Date.now() + seconds * 1000;
    const sendBtn = document.getElementById('chatSendBtn');
    const tick = () => {
      const rem = slowModeUntil - Date.now();
      if (rem <= 0) {
        clearInterval(slowModeTimer);
        slowModeTimer = null;
        if (sendBtn) {
          sendBtn.disabled = false;
          sendBtn.textContent = activeEditTarget ? 'Save' : 'Send';
        }
        return;
      }
      if (sendBtn) {
        sendBtn.disabled = true;
        sendBtn.textContent = `${Math.ceil(rem / 1000)}s`;
      }
    };
    if (slowModeTimer) clearInterval(slowModeTimer);
    tick();
    slowModeTimer = setInterval(tick, 250);
  }

  async function commitMessageEdit(editTarget, nextText) {
    const c = core();
    const input = document.getElementById('chatMessageInput');
    const sendBtn = document.getElementById('chatSendBtn');

    if (nextText === editTarget.originalBody) {
      clearComposerContext();
      return;
    }

    if (sendBtn) sendBtn.disabled = true;
    try {
      if (extendedSchemaSupported !== false) {
        const { data, error } = await c.state.supabase
          .from('chat_messages')
          .update({ body: nextText })
          .eq('id', editTarget.id)
          .select(EXTENDED_SELECT)
          .single();

        if (error) {
          if (isMissingColumnError(error) || /permission denied/i.test(String(error.message || ''))) {
            extendedSchemaSupported = false;
          } else {
            throw error;
          }
        } else if (data) {
          upsertRealtimeMessage(data, false);
        }
      }

      if (extendedSchemaSupported === false) {
        localEditFallback.set(editTarget.id, nextText);
        const existing = messagesState.find(m => m.id === editTarget.id);
        if (existing) {
          existing.body = nextText;
          existing.edited_at = new Date().toISOString();
        }
        renderMessagesList(false);
      }

      activeEditTarget = null;
      syncContextBarUi();
      if (input) {
        input.value = '';
        autoResizeComposerTextarea(input);
        updateCharacterCounter(0);
      }
      if (sendBtn && Date.now() >= slowModeUntil) sendBtn.disabled = false;
    } catch (_) {
      if (sendBtn && Date.now() >= slowModeUntil) sendBtn.disabled = false;
      c.showToast('Could not edit message right now', 'amber');
    }
  }

  async function sendMessage() {
    const c = core();
    if (!c || !c.state.supabase || !c.state.user) return;
    if (c.state.profile && c.state.profile.is_muted) {
      updateComposerState();
      return;
    }

    const input = document.getElementById('chatMessageInput');
    const sendBtn = document.getElementById('chatSendBtn');
    const text = String((input && input.value) || '').trim();
    if (!text || text.length > 300) return;

    // Handle active message edit immediately (not subject to new-post slow-mode)
    if (activeEditTarget) {
      await commitMessageEdit(activeEditTarget, text);
      return;
    }

    if (Date.now() < slowModeUntil) return;

    const replySnapshot = activeReplyTarget ? { ...activeReplyTarget } : null;
    if (sendBtn) sendBtn.disabled = true;

    try {
      const basePayload = {
        room: activeRoom,
        user_id: c.state.user.id,
        author_name: (c.state.profile && c.state.profile.display_name) || 'ICSE Student',
        body: text
      };

      let insertedRow = null;

      if (extendedSchemaSupported !== false) {
        const extPayload = replySnapshot
          ? {
              ...basePayload,
              reply_to_id: replySnapshot.id,
              reply_preview: { author: replySnapshot.authorName, snippet: replySnapshot.snippet }
            }
          : basePayload;

        const resExt = await c.state.supabase
          .from('chat_messages')
          .insert(extPayload)
          .select(EXTENDED_SELECT)
          .single();

        if (resExt.error && isMissingColumnError(resExt.error)) {
          extendedSchemaSupported = false;
        } else if (resExt.error) {
          throw resExt.error;
        } else {
          extendedSchemaSupported = true;
          insertedRow = resExt.data;
        }
      }

      if (!insertedRow && extendedSchemaSupported === false) {
        const resBase = await c.state.supabase
          .from('chat_messages')
          .insert(basePayload)
          .select(BASE_SELECT)
          .single();
        if (resBase.error) throw resBase.error;
        insertedRow = resBase.data;
        if (insertedRow && replySnapshot) {
          localReplyFallback.set(insertedRow.id, {
            replyToId: replySnapshot.id,
            author: replySnapshot.authorName,
            snippet: replySnapshot.snippet
          });
        }
      }

      activeReplyTarget = null;
      syncContextBarUi();

      if (input) {
        input.value = '';
        autoResizeComposerTextarea(input);
        updateCharacterCounter(0);
      }
      if (insertedRow) upsertRealtimeMessage(insertedRow, true);
      startSlowModeCountdown(4);
    } catch (err) {
      const errMsg = String((err && err.message) || '');
      if (/muted/i.test(errMsg)) {
        if (c.state.profile) c.state.profile.is_muted = true;
        updateComposerState();
        c.showToast('Your account is currently muted by a moderator.', 'amber');
      } else if (/row-level security|policy/i.test(errMsg)) {
        c.showToast('Slow mode active — wait 4 seconds between messages.', 'amber');
        startSlowModeCountdown(4);
      } else {
        c.showToast('Message could not be sent. Please try again.', 'amber');
        if (sendBtn) sendBtn.disabled = false;
      }
    }
  }

  async function deleteMessage(messageId) {
    const c = core();
    if (!c || !c.state.supabase || !c.state.user || !messageId) return;
    try {
      const { error } = await c.state.supabase.from('chat_messages').delete().eq('id', messageId);
      if (error) throw error;
      removeRealtimeMessage(messageId);
      c.showToast('Message deleted');
    } catch (_) {
      c.showToast('Could not delete message', 'amber');
    }
  }

  async function toggleUserMuteStatus(targetUserId, targetName, shouldMute, msgId) {
    const c = core();
    if (!c || !c.state.supabase || !c.state.profile || c.state.profile.role !== 'admin') return;
    const key = `${msgId}:${targetUserId}`;
    if (pendingMuteKey !== key) {
      pendingMuteKey = key;
      renderMessagesList(false);
      setTimeout(() => {
        if (pendingMuteKey === key) {
          pendingMuteKey = null;
          renderMessagesList(false);
        }
      }, 4000);
      return;
    }

    pendingMuteKey = null;
    try {
      const { error } = await c.state.supabase
        .from('profiles')
        .update({ is_muted: shouldMute })
        .eq('id', targetUserId);
      if (error) throw error;
      if (shouldMute) mutedUserIds.add(targetUserId);
      else mutedUserIds.delete(targetUserId);
      renderMessagesList(false);
      c.showToast(`${shouldMute ? 'Muted' : 'Unmuted'} ${targetName || 'student'}`, shouldMute ? 'amber' : 'emerald');
    } catch (_) {
      c.showToast('Could not update mute status', 'amber');
    }
  }

  // ==========================================================================
  // SUPABASE ROOM LOADING & REALTIME CHANNEL LIFECYCLE
  // ==========================================================================
  async function closeActiveChannel() {
    const c = core();
    if (activeChannel && c && c.state.supabase) {
      const ch = activeChannel;
      activeChannel = null;
      try {
        await c.state.supabase.removeChannel(ch);
      } catch (_) {}
    }
    setConnectionBadge('offline');
  }

  async function loadMutedStatusForAdmin(userIds) {
    const c = core();
    if (!c || !c.state.supabase || !c.state.profile || c.state.profile.role !== 'admin') return;
    const uniqueIds = Array.from(new Set(userIds.filter(Boolean)));
    if (uniqueIds.length === 0) return;
    try {
      const { data } = await c.state.supabase.from('profiles').select('id, is_muted').in('id', uniqueIds);
      if (Array.isArray(data)) {
        data.forEach(row => {
          if (row.is_muted) mutedUserIds.add(row.id);
          else mutedUserIds.delete(row.id);
        });
      }
    } catch (_) {}
  }

  async function queryRoomMessagesWithFallback(supabase, room) {
    if (extendedSchemaSupported !== false) {
      const resExt = await supabase
        .from('chat_messages')
        .select(EXTENDED_SELECT)
        .eq('room', room)
        .order('created_at', { ascending: false })
        .limit(75);

      if (!resExt.error) {
        extendedSchemaSupported = true;
        return resExt.data || [];
      }
      if (!isMissingColumnError(resExt.error)) {
        throw resExt.error;
      }
      extendedSchemaSupported = false;
    }

    const resBase = await supabase
      .from('chat_messages')
      .select(BASE_SELECT)
      .eq('room', room)
      .order('created_at', { ascending: false })
      .limit(75);

    if (resBase.error) throw resBase.error;
    return resBase.data || [];
  }

  async function loadAndSubscribeRoom(room) {
    const c = core();
    if (!c || !c.state.supabase) return;
    const myToken = ++switchToken;

    await closeActiveChannel();
    if (myToken !== switchToken || !isOpen()) return;

    const loadingEl = document.getElementById('chatLoadingState');
    const emptyEl = document.getElementById('chatEmptyState');
    const listEl = document.getElementById('chatMessagesList');
    if (loadingEl) loadingEl.classList.remove('hidden');
    if (emptyEl) emptyEl.classList.add('hidden');
    if (listEl) listEl.innerHTML = '';
    unreadBelowCount = 0;
    updateJumpPillState();
    setConnectionBadge('connecting');

    try {
      const rows = await queryRoomMessagesWithFallback(c.state.supabase, room);
      if (myToken !== switchToken || !isOpen()) return;

      const chronological = Array.isArray(rows) ? rows.slice().reverse() : [];
      messagesState = chronological;
      messageIds = new Set(chronological.map(m => m.id));

      if (c.state.profile && c.state.profile.role === 'admin') {
        await loadMutedStatusForAdmin(chronological.map(m => m.user_id));
        if (myToken !== switchToken || !isOpen()) return;
      }

      if (loadingEl) loadingEl.classList.add('hidden');
      renderMessagesList(true);

      const channel = c.state.supabase
        .channel(`podha-chat-${room}-${myToken}`)
        .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'chat_messages', filter: `room=eq.${room}` }, (payload) => {
          if (myToken !== switchToken || !isOpen()) return;
          if (payload && payload.new) {
            const isMine = Boolean(c.state.user && payload.new.user_id === c.state.user.id);
            upsertRealtimeMessage(payload.new, isMine);
          }
        })
        .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'chat_messages', filter: `room=eq.${room}` }, (payload) => {
          if (myToken !== switchToken || !isOpen()) return;
          if (payload && payload.new && payload.new.id) {
            upsertRealtimeMessage(payload.new, false);
          }
        })
        .on('postgres_changes', { event: 'DELETE', schema: 'public', table: 'chat_messages', filter: `room=eq.${room}` }, (payload) => {
          if (myToken !== switchToken || !isOpen()) return;
          if (payload && payload.old && payload.old.id) {
            removeRealtimeMessage(payload.old.id);
          }
        })
        .subscribe((status) => {
          if (myToken !== switchToken) return;
          if (status === 'SUBSCRIBED') setConnectionBadge('live');
          else if (status === 'CLOSED' || status === 'CHANNEL_ERROR') setConnectionBadge('offline');
        });

      activeChannel = channel;
    } catch (_) {
      if (loadingEl) loadingEl.classList.add('hidden');
      setConnectionBadge('offline');
      c.showToast('Could not load chat room right now', 'amber');
    }
  }

  async function open(savePreference = true) {
    const c = core();
    if (!c || !c.state.supabase) {
      if (c) c.showToast('Study Chat requires Supabase configuration', 'amber');
      return;
    }
    ensureModernChatDom();

    const drawer = document.getElementById('studyChatDrawer');
    const backdrop = document.getElementById('studyChatBackdrop');
    if (!drawer) return;

    const isMobile = isMobileViewport();
    if (isMobile) {
      savedMobileScrollY = global.scrollY || global.pageYOffset || 0;
      document.body.classList.add('overflow-hidden', 'chat-mobile-open');
      if (backdrop) backdrop.classList.remove('hidden');
      c.highlightActiveNavigation('chat');
    } else if (backdrop) {
      backdrop.classList.add('hidden');
    }

    drawer.classList.remove('hidden');
    syncMobileVisualViewport();

    updateToggleUiState(true);
    if (savePreference && !isMobile) {
      try { localStorage.setItem(c.STORAGE_KEYS.CHAT_SIDEBAR, 'open'); } catch (_) {}
    }

    updateComposerState();
    await loadAndSubscribeRoom(activeRoom);
  }

  async function close(savePreference = true) {
    const c = core();
    const wasMobileLocked = document.body.classList.contains('chat-mobile-open');
    const drawer = document.getElementById('studyChatDrawer');
    const backdrop = document.getElementById('studyChatBackdrop');
    if (drawer) drawer.classList.add('hidden');
    if (backdrop) backdrop.classList.add('hidden');

    openReactionPickerMsgId = null;
    activeMobileActionMsgId = null;
    clearComposerContext();

    updateToggleUiState(false);
    document.body.classList.remove('overflow-hidden', 'chat-mobile-open');
    syncMobileVisualViewport();

    if (wasMobileLocked && savedMobileScrollY > 0) {
      try { global.scrollTo(0, savedMobileScrollY); } catch (_) {}
    }

    if (c && document.body && document.body.dataset.route) {
      c.highlightActiveNavigation(document.body.dataset.route);
    }

    if (savePreference && c && !isMobileViewport()) {
      try { localStorage.setItem(c.STORAGE_KEYS.CHAT_SIDEBAR, 'closed'); } catch (_) {}
    }

    switchToken += 1;
    await closeActiveChannel();
  }

  async function toggle() {
    if (isOpen()) await close(true);
    else await open(true);
  }

  async function switchRoom(room) {
    if (!ALLOWED_ROOMS.includes(room)) return;
    activeRoom = room;
    pendingMuteKey = null;
    openReactionPickerMsgId = null;
    activeMobileActionMsgId = null;
    clearComposerContext();

    document.querySelectorAll('.chat-room-pill').forEach(btn => {
      const active = btn.getAttribute('data-chat-room') === room;
      btn.className = active
        ? 'chat-room-pill lg-spring min-h-[30px] px-2.5 py-1 rounded-full lg-pill-active text-[11px] font-semibold whitespace-nowrap shrink-0'
        : 'chat-room-pill lg-spring min-h-[30px] px-2.5 py-1 rounded-full obs-chip text-[11px] font-semibold whitespace-nowrap shrink-0';
    });
    if (isOpen()) await loadAndSubscribeRoom(room);
  }

  function init() {
    if (initialized) return;
    initialized = true;
    const c = core();
    if (!c) return;

    ensureModernChatDom();
    bindVisualViewportListeners();

    const headerBtn = document.getElementById('openChatHeaderBtn');
    if (headerBtn) headerBtn.addEventListener('click', toggle);

    const mobileChatBtn = document.getElementById('mobileChatNavBtn');
    if (mobileChatBtn) mobileChatBtn.addEventListener('click', () => open(false));

    const closeBtn = document.getElementById('closeChatDrawerBtn');
    if (closeBtn) closeBtn.addEventListener('click', () => close(true));

    const backdrop = document.getElementById('studyChatBackdrop');
    if (backdrop) backdrop.addEventListener('click', () => close(false));

    const guestSignIn = document.getElementById('chatGuestSignInBtn');
    if (guestSignIn) guestSignIn.addEventListener('click', () => c.signInWithGoogle());

    const sendBtn = document.getElementById('chatSendBtn');
    if (sendBtn) sendBtn.addEventListener('click', sendMessage);

    const input = document.getElementById('chatMessageInput');
    if (input) {
      updateCharacterCounter(input.value.length);
      input.addEventListener('input', () => {
        autoResizeComposerTextarea(input);
        updateCharacterCounter(input.value.length);
      });
      input.addEventListener('focus', () => {
        syncMobileVisualViewport();
        if (isNearBottom()) {
          setTimeout(() => scrollToBottom(false), 120);
        }
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          sendMessage();
        } else if (e.key === 'Escape' && (activeReplyTarget || activeEditTarget)) {
          e.preventDefault();
          e.stopPropagation();
          clearComposerContext();
        }
      });
    }

    document.querySelectorAll('.chat-room-pill').forEach(btn => {
      btn.addEventListener('click', () => switchRoom(btn.getAttribute('data-chat-room')));
    });

    document.addEventListener('click', (e) => {
      if (openReactionPickerMsgId && e.target && !e.target.closest('.chat-reaction-picker, .chat-action-bar')) {
        openReactionPickerMsgId = null;
        renderMessagesList(false);
      }
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isOpen()) {
        if (openReactionPickerMsgId) {
          openReactionPickerMsgId = null;
          renderMessagesList(false);
          return;
        }
        if (activeReplyTarget || activeEditTarget) {
          clearComposerContext();
          return;
        }
        if (isMobileViewport()) {
          close(false);
        }
      }
    });

    global.addEventListener('pagehide', closeActiveChannel);
    global.addEventListener('beforeunload', closeActiveChannel);

    let restoredDesktopPref = false;
    c.onAuthChange(() => {
      updateComposerState();
      if (isOpen()) {
        loadAndSubscribeRoom(activeRoom);
      } else if (!restoredDesktopPref && c.state.supabase && !isMobileViewport()) {
        restoredDesktopPref = true;
        try {
          const explicit = localStorage.getItem(c.STORAGE_KEYS.CHAT_SIDEBAR);
          const prefMode = c.state.uiPrefs.chatDefaultDesktop || 'collapsed';
          const isHome = document.body && document.body.dataset.route === 'home';
          const shouldAutoOpen = !isHome && (
            explicit === 'open' || (explicit === null && prefMode === 'expanded')
          );
          if (shouldAutoOpen) open(false);
        } catch (_) {}
      }
    });
  }

  const PodhaChat = {
    ALLOWED_ROOMS,
    ALLOWED_REACTIONS,
    GROUP_WINDOW_MS,
    init,
    open,
    close,
    toggle,
    isOpen,
    switchRoom,
    sendMessage,
    canGroupWithPrevious,
    appendSafeMessageBody,
    buildChatMessageElement
  };

  global.PodhaChat = PodhaChat;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = PodhaChat;
  }
})(typeof window !== 'undefined' ? window : globalThis);
