/**
 * PoDha ICSE — Reusable Moderated Study Chat Rail / Mobile Sheet (window.PodhaChat)
 * - Desktop (>= 768px): Collapsible floating 340px right sidebar (default collapsed < 1280px unless configured)
 * - Mobile (< 768px): Full-height 100dvh slide-over sheet with safe-area anchored composer
 * - Connection-efficient: Supabase Realtime channel active ONLY while chat is open
 * - 100% XSS-safe DOM builder (document.createElement + textContent ONLY)
 * - Inline 2-step Admin Mute/Unmute confirmation (no native alert/confirm)
 */
(function (global) {
  'use strict';

  const ALLOWED_ROOMS = ['general', 'maths', 'physics', 'chemistry', 'other'];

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

  function core() {
    return global.PodhaCore;
  }

  function isOpen() {
    const drawer = document.getElementById('studyChatDrawer');
    return Boolean(drawer && !drawer.classList.contains('hidden'));
  }

  function setConnectionBadge(status) {
    const dot = document.getElementById('chatConnectionDot');
    const text = document.getElementById('chatConnectionText');
    if (!dot || !text) return;
    if (status === 'live') {
      dot.className = 'w-1.5 h-1.5 rounded-full bg-[#14b8a6]';
      text.textContent = 'Connected';
    } else if (status === 'connecting') {
      dot.className = 'w-1.5 h-1.5 rounded-full bg-amber-400';
      text.textContent = 'Connecting';
    } else {
      dot.className = 'w-1.5 h-1.5 rounded-full bg-[#6d7572]';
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

  function formatChatTime(isoString) {
    const ts = new Date(isoString).getTime();
    if (!Number.isFinite(ts)) return '';
    const diffSec = Math.floor((Date.now() - ts) / 1000);
    if (diffSec < 60) return 'now';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
    if (diffSec < 86400) return new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return new Date(ts).toLocaleDateString([], { day: 'numeric', month: 'short' });
  }

  /**
   * 100% XSS-safe message DOM builder.
   * Uses document.createElement + textContent ONLY — NEVER writes user input into innerHTML.
   */
  function buildChatMessageElement(msg, opts = {}) {
    const currentUserId = opts.currentUserId || null;
    const isCurrentUserAdmin = Boolean(opts.isCurrentUserAdmin);
    const isAuthorMuted = Boolean(opts.isAuthorMuted);
    const isConfirmingMute = Boolean(opts.isConfirmingMute);
    const isOwn = Boolean(currentUserId && msg.user_id === currentUserId);
    const canDelete = isOwn || isCurrentUserAdmin;
    const canToggleMute = isCurrentUserAdmin && msg.author_role !== 'admin' && !isOwn;

    const wrapper = document.createElement('div');
    wrapper.dataset.msgId = String(msg.id || '');
    wrapper.className = isOwn
      ? 'lg-surface-content rounded-2xl p-3 border-[#14b8a6]/30 bg-[#14b8a6]/[0.07] space-y-1'
      : 'lg-surface-content rounded-2xl p-3 space-y-1';

    const header = document.createElement('div');
    header.className = 'flex items-center justify-between gap-2';

    const authorGroup = document.createElement('div');
    authorGroup.className = 'flex items-center gap-1.5 min-w-0';

    const authorSpan = document.createElement('span');
    authorSpan.className = 'text-xs font-bold text-[#f4f5f4] truncate';
    authorSpan.textContent = String(msg.author_name || 'ICSE Student');
    authorGroup.appendChild(authorSpan);

    if (msg.author_role === 'admin') {
      const modPill = document.createElement('span');
      modPill.className = 'px-1.5 py-0.5 rounded bg-[#14b8a6]/20 text-[#2dd4bf] border border-[#14b8a6]/35 text-[9px] font-bold uppercase tracking-wide shrink-0';
      modPill.textContent = 'MOD';
      authorGroup.appendChild(modPill);
    }

    const timeSpan = document.createElement('span');
    timeSpan.className = 'text-[10px] text-[#6d7572] font-mono shrink-0';
    timeSpan.textContent = formatChatTime(msg.created_at);
    authorGroup.appendChild(timeSpan);

    header.appendChild(authorGroup);

    if (canDelete || canToggleMute) {
      const actions = document.createElement('div');
      actions.className = 'flex items-center gap-1 shrink-0';

      if (canToggleMute) {
        const muteBtn = document.createElement('button');
        muteBtn.type = 'button';
        muteBtn.className = isConfirmingMute
          ? 'px-2 py-0.5 rounded-lg bg-rose-600 text-white text-[10px] font-bold lg-spring'
          : (isAuthorMuted
            ? 'px-1.5 py-0.5 rounded-lg bg-[#14b8a6]/15 hover:bg-[#14b8a6] text-[#2dd4bf] hover:text-[#060708] border border-[#14b8a6]/30 text-[10px] font-semibold lg-spring'
            : 'px-1.5 py-0.5 rounded-lg bg-amber-500/15 hover:bg-amber-500 text-amber-300 hover:text-[#060708] border border-amber-400/25 text-[10px] font-semibold lg-spring');
        muteBtn.textContent = isConfirmingMute
          ? (isAuthorMuted ? 'Confirm Unmute' : 'Confirm Mute')
          : (isAuthorMuted ? 'Unmute' : 'Mute');
        if (typeof opts.onToggleMute === 'function') {
          muteBtn.addEventListener('click', () => opts.onToggleMute(msg.user_id, msg.author_name, !isAuthorMuted, msg.id));
        }
        actions.appendChild(muteBtn);
      }

      if (canDelete) {
        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'px-1.5 py-0.5 rounded-lg text-[#6d7572] hover:text-rose-300 hover:bg-rose-500/15 text-[10px] font-semibold lg-spring';
        delBtn.textContent = 'Delete';
        if (typeof opts.onDelete === 'function') {
          delBtn.addEventListener('click', () => opts.onDelete(msg.id));
        }
        actions.appendChild(delBtn);
      }

      header.appendChild(actions);
    }

    const bodyEl = document.createElement('p');
    bodyEl.className = 'text-xs sm:text-[13px] text-[#a1a7a5] leading-relaxed whitespace-pre-wrap break-words';
    bodyEl.textContent = String(msg.body || '');

    wrapper.appendChild(header);
    wrapper.appendChild(bodyEl);
    return wrapper;
  }

  function isNearBottom() {
    const container = document.getElementById('chatMessagesContainer');
    if (!container) return true;
    return (container.scrollHeight - container.scrollTop - container.clientHeight) <= 80;
  }

  function scrollToBottom() {
    const container = document.getElementById('chatMessagesContainer');
    if (container) container.scrollTop = container.scrollHeight;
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

    messagesState.forEach(msg => {
      const node = buildChatMessageElement(msg, {
        currentUserId,
        isCurrentUserAdmin,
        isAuthorMuted: mutedUserIds.has(msg.user_id),
        isConfirmingMute: pendingMuteKey === `${msg.id}:${msg.user_id}`,
        onDelete: deleteMessage,
        onToggleMute: toggleUserMuteStatus
      });
      listEl.appendChild(node);
    });

    if (shouldScroll) scrollToBottom();
  }

  function appendRealtimeMessage(msg, forceScroll = false) {
    if (!msg || !msg.id || messageIds.has(msg.id)) return;
    const shouldScroll = forceScroll || isNearBottom();
    messageIds.add(msg.id);
    messagesState.push(msg);

    const emptyEl = document.getElementById('chatEmptyState');
    if (emptyEl) emptyEl.classList.add('hidden');

    const listEl = document.getElementById('chatMessagesList');
    if (listEl) {
      const c = core();
      const node = buildChatMessageElement(msg, {
        currentUserId: c && c.state.user ? c.state.user.id : null,
        isCurrentUserAdmin: Boolean(c && c.state.profile && c.state.profile.role === 'admin'),
        isAuthorMuted: mutedUserIds.has(msg.user_id),
        isConfirmingMute: pendingMuteKey === `${msg.id}:${msg.user_id}`,
        onDelete: deleteMessage,
        onToggleMute: toggleUserMuteStatus
      });
      listEl.appendChild(node);
    }
    if (shouldScroll) scrollToBottom();
  }

  function removeRealtimeMessage(msgId) {
    if (!msgId) return;
    messageIds.delete(msgId);
    messagesState = messagesState.filter(m => m.id !== msgId);
    const listEl = document.getElementById('chatMessagesList');
    if (listEl) {
      const safeId = (typeof CSS !== 'undefined' && CSS.escape) ? CSS.escape(String(msgId)) : String(msgId);
      const existing = listEl.querySelector(`[data-msg-id="${safeId}"]`);
      if (existing) existing.remove();
    }
    const emptyEl = document.getElementById('chatEmptyState');
    if (emptyEl) emptyEl.classList.toggle('hidden', messagesState.length > 0);
  }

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
    setConnectionBadge('connecting');

    try {
      const { data, error } = await c.state.supabase
        .from('chat_messages')
        .select('id, room, user_id, author_name, author_role, body, created_at')
        .eq('room', room)
        .order('created_at', { ascending: false })
        .limit(50);

      if (myToken !== switchToken || !isOpen()) return;
      if (error) throw error;

      const chronological = Array.isArray(data) ? data.slice().reverse() : [];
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
            appendRealtimeMessage(payload.new, isMine);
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
    const drawer = document.getElementById('studyChatDrawer');
    const backdrop = document.getElementById('studyChatBackdrop');
    if (!drawer) return;

    drawer.classList.remove('hidden');
    const isMobile = window.innerWidth < 768;
    if (isMobile) {
      if (backdrop) backdrop.classList.remove('hidden');
      document.body.classList.add('overflow-hidden');
      c.highlightActiveNavigation('chat');
    } else if (backdrop) {
      backdrop.classList.add('hidden');
    }

    updateToggleUiState(true);
    if (savePreference && !isMobile) {
      try { localStorage.setItem(c.STORAGE_KEYS.CHAT_SIDEBAR, 'open'); } catch (_) {}
    }

    updateComposerState();
    await loadAndSubscribeRoom(activeRoom);
  }

  async function close(savePreference = true) {
    const c = core();
    const drawer = document.getElementById('studyChatDrawer');
    const backdrop = document.getElementById('studyChatBackdrop');
    if (drawer) drawer.classList.add('hidden');
    if (backdrop) backdrop.classList.add('hidden');

    updateToggleUiState(false);
    document.body.classList.remove('overflow-hidden');

    if (c && document.body && document.body.dataset.route) {
      c.highlightActiveNavigation(document.body.dataset.route);
    }

    if (savePreference && c && window.innerWidth >= 768) {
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
    document.querySelectorAll('.chat-room-pill').forEach(btn => {
      const active = btn.getAttribute('data-chat-room') === room;
      btn.className = active
        ? 'chat-room-pill lg-spring min-h-[30px] px-2.5 py-1 rounded-full lg-pill-active text-[11px] font-semibold whitespace-nowrap shrink-0'
        : 'chat-room-pill lg-spring min-h-[30px] px-2.5 py-1 rounded-full obs-chip text-[11px] font-semibold whitespace-nowrap shrink-0';
    });
    if (isOpen()) await loadAndSubscribeRoom(room);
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
          sendBtn.textContent = 'Send';
        }
        return;
      }
      if (sendBtn) {
        sendBtn.disabled = true;
        sendBtn.textContent = `Wait ${Math.ceil(rem / 1000)}s`;
      }
    };
    if (slowModeTimer) clearInterval(slowModeTimer);
    tick();
    slowModeTimer = setInterval(tick, 250);
  }

  async function sendMessage() {
    const c = core();
    if (!c || !c.state.supabase || !c.state.user) return;
    if (c.state.profile && c.state.profile.is_muted) {
      updateComposerState();
      return;
    }
    if (Date.now() < slowModeUntil) return;

    const input = document.getElementById('chatMessageInput');
    const sendBtn = document.getElementById('chatSendBtn');
    const text = String((input && input.value) || '').trim();
    if (!text || text.length > 300) return;

    if (sendBtn) sendBtn.disabled = true;
    try {
      const { data, error } = await c.state.supabase
        .from('chat_messages')
        .insert({
          room: activeRoom,
          user_id: c.state.user.id,
          author_name: (c.state.profile && c.state.profile.display_name) || 'ICSE Student',
          body: text
        })
        .select('id, room, user_id, author_name, author_role, body, created_at')
        .single();

      if (error) throw error;
      if (input) {
        input.value = '';
        const counter = document.getElementById('chatCharCount');
        if (counter) counter.textContent = '0/300';
      }
      if (data) appendRealtimeMessage(data, true);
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

  function init() {
    if (initialized) return;
    initialized = true;
    const c = core();
    if (!c) return;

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
      input.addEventListener('input', () => {
        const counter = document.getElementById('chatCharCount');
        if (counter) counter.textContent = `${input.value.length}/300`;
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          sendMessage();
        }
      });
    }

    document.querySelectorAll('.chat-room-pill').forEach(btn => {
      btn.addEventListener('click', () => switchRoom(btn.getAttribute('data-chat-room')));
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && isOpen() && window.innerWidth < 768) {
        close(false);
      }
    });

    window.addEventListener('pagehide', closeActiveChannel);
    window.addEventListener('beforeunload', closeActiveChannel);

    let restoredDesktopPref = false;
    c.onAuthChange(() => {
      updateComposerState();
      if (isOpen()) {
        loadAndSubscribeRoom(activeRoom);
      } else if (!restoredDesktopPref && c.state.supabase && window.innerWidth >= 768) {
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
    init,
    open,
    close,
    toggle,
    isOpen,
    switchRoom,
    sendMessage,
    buildChatMessageElement
  };

  global.PodhaChat = PodhaChat;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = PodhaChat;
  }
})(typeof window !== 'undefined' ? window : globalThis);
