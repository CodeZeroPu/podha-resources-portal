/**
 * PoDha ICSE — Dedicated CISCE AI Answer Script Evaluator & Test Analytics (js/evaluate.js)
 *
 * Security, Speed & Mobile Guarantees:
 *  - 100% XSS-safe DOM & inline SVG rendering (createElement / createElementNS + textContent ONLY; ZERO innerHTML)
 *  - Client-side PDF.js text extraction + offscreen <canvas> JPEG compression (<= 1280px, adaptive 0.75 -> 0.62)
 *  - Zero raw photo storage: compressed images exist in memory only during POST /api/ai-evaluate
 *  - Hosted Razorpay UPI Starter Pack link integration (zero external checkout scripts; CSP verbatim)
 */
(function () {
  'use strict';

  const PDFJS_WORKER_SRC = '/vendor/pdfjs/pdf.worker.min.js';
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const MAX_SCRIPT_PAGES = 12;
  const MAX_REF_PAGES = 4;
  const TARGET_MAX_EDGE = 1280;
  const PRIMARY_JPEG_QUALITY = 0.75;
  const ADAPTIVE_JPEG_QUALITY = 0.62;
  const ADAPTIVE_BASE64_THRESHOLD = Math.floor(3.8 * 1024 * 1024);

  const MISTAKE_LABELS = {
    conceptual_gap: 'Conceptual Gap',
    missing_keywords: 'Missing CISCE Keywords',
    calculation_formula: 'Calculation / Formula',
    units_diagram: 'Units / Diagram',
    misread_question: 'Misread Question',
    incomplete_step: 'Incomplete Steps',
    none: 'Full Marks'
  };

  let evalSubjectId = 'physics';
  let qpMode = 'podha'; // 'podha' | 'upload'
  let podhaRecentPapers = [];
  let selectedPodhaPaperId = '';

  let uploadedQpText = '';
  let uploadedQpImages = []; // [{ mimeType, data }]
  let uploadedKeyText = '';
  let uploadedKeyImages = []; // [{ mimeType, data }]

  // [{ id, label, mimeType, data, previewUrl, canvasSource }]
  let scriptPages = [];
  let pageIdSeq = 1;

  let evalSubmitting = false;
  let billingRedirecting = false;
  let checkoutEnabled = false;
  let wallet = { paperCredits: 0, evalCredits: 0 };
  let evalQuota = {
    allowed: true,
    used: 0,
    remaining: 2,
    limit: 2,
    retryAfterSeconds: 0,
    globalExhausted: false,
    evalCredits: 0,
    paperCredits: 0
  };

  let evaluationsList = [];
  let analyticsData = null;
  let analyticsSubjectFilter = 'all';
  let activeReport = null;
  let activeQuestionFilter = 'all'; // 'all' | 'lost' | 'partial' | 'correct'
  let pendingDeleteEvalId = null;

  let hydratedUserId = null;
  let cooldownUntilMs = 0;
  let cooldownTimerId = null;

  function core() {
    return window.PodhaCore;
  }

  function ensurePdfJsWorker() {
    const lib = window.pdfjsLib;
    if (lib && lib.GlobalWorkerOptions && !lib.GlobalWorkerOptions.workerSrc) {
      lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_SRC;
    }
    return lib || null;
  }

  function getSubjects() {
    const syl = core().state.syllabus;
    return syl && Array.isArray(syl.subjects) ? syl.subjects : [];
  }

  function getSubjectRecord(subjectId) {
    const list = getSubjects();
    if (list.length === 0) return null;
    return list.find(s => s.subjectId === subjectId) || list[0];
  }

  function getSubjectDisplayName(subj) {
    if (!subj) return 'Physics';
    const c = core();
    if (subj.subjectId === 'computer' && c.state.prepSettings && c.state.prepSettings.electiveName) {
      return c.state.prepSettings.electiveName;
    }
    return subj.name || 'Physics';
  }

  function findSubjectIdByName(name) {
    const norm = String(name || '').trim().toLowerCase();
    if (!norm) return evalSubjectId;
    const match = getSubjects().find(s => {
      return (
        getSubjectDisplayName(s).toLowerCase() === norm ||
        String(s.name || '').toLowerCase() === norm ||
        String(s.shortName || '').toLowerCase() === norm
      );
    });
    return match ? match.subjectId : evalSubjectId;
  }

  function syncTopSwitcherLinks() {
    const q = evalSubjectId ? `?subject=${encodeURIComponent(evalSubjectId)}` : '';
    const prepTab = document.getElementById('evalSwitchPrepTab');
    const papersTab = document.getElementById('evalSwitchPapersTab');
    if (prepTab) prepTab.href = `/prep${q}`;
    if (papersTab) papersTab.href = `/papers${q}`;
  }

  function formatBytesFromBase64Chars(chars) {
    const approxBytes = Math.round((Number(chars) || 0) * 0.75);
    if (approxBytes < 1024) return `${approxBytes} B`;
    if (approxBytes < 1024 * 1024) return `${(approxBytes / 1024).toFixed(0)} KB`;
    return `${(approxBytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function showEvalError(msg) {
    const box = document.getElementById('evalErrorBox');
    if (!box) return;
    if (!msg) {
      box.textContent = '';
      box.classList.add('hidden');
      return;
    }
    box.textContent = String(msg);
    box.classList.remove('hidden');
  }

  function getRemainingCooldownSeconds() {
    if (!cooldownUntilMs) return 0;
    const rem = Math.ceil((cooldownUntilMs - Date.now()) / 1000);
    return rem > 0 ? rem : 0;
  }

  function startCooldownTicker(seconds) {
    if (cooldownTimerId) {
      clearInterval(cooldownTimerId);
      cooldownTimerId = null;
    }
    const secs = Math.max(0, Math.ceil(Number(seconds) || 0));
    if (secs <= 0) {
      cooldownUntilMs = 0;
      renderQuotaAndStarterPack();
      return;
    }
    cooldownUntilMs = Date.now() + secs * 1000;
    renderQuotaAndStarterPack();
    cooldownTimerId = setInterval(() => {
      if (getRemainingCooldownSeconds() <= 0) {
        clearInterval(cooldownTimerId);
        cooldownTimerId = null;
        cooldownUntilMs = 0;
      }
      renderQuotaAndStarterPack();
    }, 1000);
  }

  function applyQuotaAndWallet(rawQuota, rawWallet) {
    if (rawWallet && typeof rawWallet === 'object') {
      wallet = {
        paperCredits: Math.max(0, Math.floor(Number(rawWallet.paperCredits) || 0)),
        evalCredits: Math.max(0, Math.floor(Number(rawWallet.evalCredits) || 0))
      };
    }
    if (rawQuota && typeof rawQuota === 'object') {
      const limit = Number.isFinite(Number(rawQuota.limit)) ? Number(rawQuota.limit) : 2;
      const used = Number.isFinite(Number(rawQuota.used)) ? Number(rawQuota.used) : 0;
      const remaining = Number.isFinite(Number(rawQuota.remaining)) ? Number(rawQuota.remaining) : Math.max(0, limit - used);
      const retrySec = Math.max(0, Math.ceil(Number(rawQuota.retryAfterSeconds) || 0));
      const eCredits = Number.isFinite(Number(rawQuota.evalCredits)) ? Math.max(0, Math.floor(Number(rawQuota.evalCredits))) : wallet.evalCredits;
      const pCredits = Number.isFinite(Number(rawQuota.paperCredits)) ? Math.max(0, Math.floor(Number(rawQuota.paperCredits))) : wallet.paperCredits;

      wallet = { paperCredits: pCredits, evalCredits: eCredits };
      evalQuota = {
        allowed: Boolean(rawQuota.allowed),
        used,
        remaining,
        limit,
        retryAfterSeconds: retrySec,
        globalExhausted: Boolean(rawQuota.globalExhausted),
        evalCredits: eCredits,
        paperCredits: pCredits
      };
      if (retrySec > 0) {
        startCooldownTicker(retrySec);
        return;
      }
    }
    renderQuotaAndStarterPack();
  }

  // ==========================================================================
  // CLIENT-SIDE CANVAS IMAGE COMPRESSION & PDF.JS EXTRACTION
  // ==========================================================================
  function loadImageFromFile(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        resolve(img);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        reject(new Error(`Could not decode image "${file.name}".`));
      };
      img.src = url;
    });
  }

  function renderSourceToCompressedCanvas(drawable, srcWidth, srcHeight, maxEdge = TARGET_MAX_EDGE) {
    const scale = Math.min(1, maxEdge / Math.max(srcWidth || 1, srcHeight || 1));
    const targetW = Math.max(1, Math.round(srcWidth * scale));
    const targetH = Math.max(1, Math.round(srcHeight * scale));
    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, targetW, targetH);
    ctx.drawImage(drawable, 0, 0, targetW, targetH);
    return canvas;
  }

  function canvasToJpegPayload(canvas, quality) {
    const dataUrl = canvas.toDataURL('image/jpeg', quality);
    const commaIdx = dataUrl.indexOf(',');
    const base64 = commaIdx !== -1 ? dataUrl.slice(commaIdx + 1) : dataUrl;
    return {
      mimeType: 'image/jpeg',
      data: base64,
      dataUrl
    };
  }

  async function processReferenceFiles(fileList, maxPages) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return { text: '', images: [] };

    const firstPdf = files.find(f => f.type === 'application/pdf' || /\.pdf$/i.test(f.name));
    if (firstPdf) {
      const pdfjs = ensurePdfJsWorker();
      if (!pdfjs) {
        throw new Error('PDF reader module is still loading. Please retry in a second.');
      }
      const buf = await firstPdf.arrayBuffer();
      const loadingTask = pdfjs.getDocument({ data: new Uint8Array(buf) });
      const pdfDoc = await loadingTask.promise;
      try {
        let extracted = '';
        const textPages = Math.min(pdfDoc.numPages, 15);
        for (let p = 1; p <= textPages; p++) {
          const page = await pdfDoc.getPage(p);
          const tc = await page.getTextContent();
          const pageStr = (tc.items || []).map(it => it.str || '').join(' ').replace(/\s+/g, ' ').trim();
          if (pageStr) {
            extracted += `[Page ${p}] ${pageStr}\n`;
          }
          if (extracted.length >= 23000) break;
        }

        const nonSpaceLen = extracted.replace(/\s+/g, '').length;
        if (nonSpaceLen >= 120) {
          return { text: extracted.slice(0, 23500), images: [], pageCount: pdfDoc.numPages, mode: 'text' };
        }

        // Scanned PDF (< 120 chars of embedded text) -> render up to maxPages to compressed JPEG
        const renderCount = Math.min(pdfDoc.numPages, maxPages);
        const images = [];
        for (let p = 1; p <= renderCount; p++) {
          const page = await pdfDoc.getPage(p);
          const baseVp = page.getViewport({ scale: 1 });
          const fitScale = Math.min(2.0, TARGET_MAX_EDGE / Math.max(baseVp.width, baseVp.height));
          const vp = page.getViewport({ scale: fitScale });
          const canvas = document.createElement('canvas');
          canvas.width = Math.max(1, Math.round(vp.width));
          canvas.height = Math.max(1, Math.round(vp.height));
          const ctx = canvas.getContext('2d');
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await page.render({ canvasContext: ctx, viewport: vp }).promise;
          const encoded = canvasToJpegPayload(canvas, PRIMARY_JPEG_QUALITY);
          images.push({ mimeType: encoded.mimeType, data: encoded.data });
        }
        return { text: '', images, pageCount: renderCount, mode: 'scanned_pdf' };
      } finally {
        await pdfDoc.destroy().catch(() => {});
      }
    }

    // Image files (up to maxPages)
    const imageFiles = files
      .filter(f => /^image\/(jpeg|png|webp)$/i.test(f.type) || /\.(jpe?g|png|webp)$/i.test(f.name))
      .slice(0, maxPages);

    if (imageFiles.length === 0) {
      throw new Error('Unsupported file format. Upload a PDF, JPEG, PNG, or WebP file.');
    }

    const images = [];
    for (const imgFile of imageFiles) {
      const img = await loadImageFromFile(imgFile);
      const canvas = renderSourceToCompressedCanvas(img, img.naturalWidth || img.width, img.naturalHeight || img.height);
      const encoded = canvasToJpegPayload(canvas, PRIMARY_JPEG_QUALITY);
      images.push({ mimeType: encoded.mimeType, data: encoded.data });
    }
    return { text: '', images, pageCount: images.length, mode: 'images' };
  }

  function applyAdaptiveRecompressionIfNeeded() {
    const qpChars = uploadedQpImages.reduce((acc, im) => acc + im.data.length, 0);
    const keyChars = uploadedKeyImages.reduce((acc, im) => acc + im.data.length, 0);
    const scriptChars = scriptPages.reduce((acc, pg) => acc + pg.data.length, 0);

    if (qpChars + keyChars + scriptChars <= ADAPTIVE_BASE64_THRESHOLD) return;

    scriptPages.forEach(pg => {
      if (pg.canvas && !pg.recompressed) {
        const smallerCanvas = renderSourceToCompressedCanvas(pg.canvas, pg.canvas.width, pg.canvas.height, 1120);
        const encoded = canvasToJpegPayload(smallerCanvas, ADAPTIVE_JPEG_QUALITY);
        pg.canvas = smallerCanvas;
        pg.data = encoded.data;
        pg.previewUrl = encoded.dataUrl;
        pg.recompressed = true;
      }
    });
  }

  async function appendScriptFiles(fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;

    const remainingSlots = MAX_SCRIPT_PAGES - scriptPages.length;
    if (remainingSlots <= 0) {
      core().showToast(`Maximum ${MAX_SCRIPT_PAGES} handwritten pages reached`, 'amber');
      return;
    }

    showEvalError('');
    for (const file of files) {
      if (scriptPages.length >= MAX_SCRIPT_PAGES) break;

      if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
        const pdfjs = ensurePdfJsWorker();
        if (!pdfjs) throw new Error('PDF reader module is still loading. Please retry.');
        const buf = await file.arrayBuffer();
        const pdfDoc = await pdfjs.getDocument({ data: new Uint8Array(buf) }).promise;
        try {
          const maxToRender = Math.min(pdfDoc.numPages, MAX_SCRIPT_PAGES - scriptPages.length);
          for (let p = 1; p <= maxToRender; p++) {
            const page = await pdfDoc.getPage(p);
            const baseVp = page.getViewport({ scale: 1 });
            const fitScale = Math.min(2.0, TARGET_MAX_EDGE / Math.max(baseVp.width, baseVp.height));
            const vp = page.getViewport({ scale: fitScale });
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round(vp.width));
            canvas.height = Math.max(1, Math.round(vp.height));
            const ctx = canvas.getContext('2d');
            ctx.fillStyle = '#ffffff';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            await page.render({ canvasContext: ctx, viewport: vp }).promise;
            const encoded = canvasToJpegPayload(canvas, PRIMARY_JPEG_QUALITY);
            scriptPages.push({
              id: `sp_${pageIdSeq++}`,
              mimeType: encoded.mimeType,
              data: encoded.data,
              previewUrl: encoded.dataUrl,
              canvas,
              recompressed: false
            });
          }
        } finally {
          await pdfDoc.destroy().catch(() => {});
        }
      } else if (/^image\/(jpeg|png|webp)$/i.test(file.type) || /\.(jpe?g|png|webp)$/i.test(file.name)) {
        const img = await loadImageFromFile(file);
        const canvas = renderSourceToCompressedCanvas(img, img.naturalWidth || img.width, img.naturalHeight || img.height);
        const encoded = canvasToJpegPayload(canvas, PRIMARY_JPEG_QUALITY);
        scriptPages.push({
          id: `sp_${pageIdSeq++}`,
          mimeType: encoded.mimeType,
          data: encoded.data,
          previewUrl: encoded.dataUrl,
          canvas,
          recompressed: false
        });
      } else {
        throw new Error(`Unsupported file "${file.name}". Upload JPEG, PNG, WebP, or PDF.`);
      }
    }

    applyAdaptiveRecompressionIfNeeded();
    renderScriptThumbnails();
    renderQuotaAndStarterPack();
  }

  // ==========================================================================
  // UI RENDERERS (100% XSS-SAFE DOM + INLINE SVG)
  // ==========================================================================
  function renderSubjectSelects() {
    const subjects = getSubjects();
    const sel = document.getElementById('evalSubjectSelect');
    const analyticsSel = document.getElementById('evalAnalyticsSubjectFilter');

    if (sel && subjects.length > 0) {
      if (!subjects.some(s => s.subjectId === evalSubjectId)) {
        evalSubjectId = subjects[0].subjectId;
      }
      sel.replaceChildren();
      subjects.forEach(s => {
        const opt = document.createElement('option');
        opt.value = s.subjectId;
        opt.textContent = getSubjectDisplayName(s);
        if (s.subjectId === evalSubjectId) opt.selected = true;
        sel.appendChild(opt);
      });
    }

    if (analyticsSel && subjects.length > 0) {
      const currentVal = analyticsSubjectFilter || 'all';
      analyticsSel.replaceChildren();
      const allOpt = document.createElement('option');
      allOpt.value = 'all';
      allOpt.textContent = 'All Subjects';
      analyticsSel.appendChild(allOpt);

      subjects.forEach(s => {
        const disp = getSubjectDisplayName(s);
        const opt = document.createElement('option');
        opt.value = disp;
        opt.textContent = disp;
        if (disp === currentVal) opt.selected = true;
        analyticsSel.appendChild(opt);
      });
    }

    syncTopSwitcherLinks();
  }

  function renderPodhaPapersDropdown() {
    const sel = document.getElementById('evalPodhaPaperSelect');
    const meta = document.getElementById('evalPodhaPaperMeta');
    if (!sel) return;

    sel.replaceChildren();
    if (podhaRecentPapers.length === 0) {
      const emptyOpt = document.createElement('option');
      emptyOpt.value = '';
      emptyOpt.textContent = 'No saved PoDha AI papers yet — switch to "Upload PDF / Photos" or generate a paper first';
      sel.appendChild(emptyOpt);
      selectedPodhaPaperId = '';
      if (meta) {
        meta.textContent = 'Tip: Generate a paper in AI Papers first, or switch Step 1 to "Upload PDF / Photos" for any school prelim paper.';
      }
      return;
    }

    if (!selectedPodhaPaperId || !podhaRecentPapers.some(p => p.id === selectedPodhaPaperId)) {
      selectedPodhaPaperId = podhaRecentPapers[0].id;
    }

    podhaRecentPapers.forEach(p => {
      const opt = document.createElement('option');
      opt.value = p.id;
      const chCount = Array.isArray(p.chapters) ? p.chapters.length : 0;
      opt.textContent = `${p.subject} — ${p.marks} Marks (${chCount} ch · ${p.difficulty || 'board'})`;
      if (p.id === selectedPodhaPaperId) opt.selected = true;
      sel.appendChild(opt);
    });

    const chosen = podhaRecentPapers.find(p => p.id === selectedPodhaPaperId);
    if (chosen && meta) {
      meta.textContent = `Includes official CISCE marking scheme for ${(chosen.paper && chosen.paper.title) || chosen.subject}.`;
    }
  }

  function renderQpModeTabs() {
    const podhaBtn = document.getElementById('evalModePodhaBtn');
    const uploadBtn = document.getElementById('evalModeUploadBtn');
    const podhaPanel = document.getElementById('evalModePodhaPanel');
    const uploadPanel = document.getElementById('evalModeUploadPanel');

    const isPodha = qpMode === 'podha';
    if (podhaBtn) {
      podhaBtn.className = isPodha
        ? 'px-3 py-1 rounded-full text-xs font-semibold lg-pill-active lg-spring'
        : 'px-3 py-1 rounded-full text-xs font-semibold text-[#a1a7a5] hover:text-[#f4f5f4] lg-spring';
    }
    if (uploadBtn) {
      uploadBtn.className = !isPodha
        ? 'px-3 py-1 rounded-full text-xs font-semibold lg-pill-active lg-spring'
        : 'px-3 py-1 rounded-full text-xs font-semibold text-[#a1a7a5] hover:text-[#f4f5f4] lg-spring';
    }
    if (podhaPanel) podhaPanel.classList.toggle('hidden', !isPodha);
    if (uploadPanel) uploadPanel.classList.toggle('hidden', isPodha);
  }

  function renderScriptThumbnails() {
    const grid = document.getElementById('evalScriptThumbsGrid');
    const sizeBadge = document.getElementById('evalScriptSizeBadge');
    const clearBtn = document.getElementById('evalClearScriptBtn');
    if (!grid) return;

    const totalB64Chars = scriptPages.reduce((sum, pg) => sum + pg.data.length, 0);
    if (sizeBadge) {
      sizeBadge.textContent = scriptPages.length > 0
        ? `${scriptPages.length} / ${MAX_SCRIPT_PAGES} pages \u2022 ${formatBytesFromBase64Chars(totalB64Chars)}`
        : `0 / ${MAX_SCRIPT_PAGES} pages`;
    }
    if (clearBtn) {
      clearBtn.classList.toggle('hidden', scriptPages.length === 0);
    }

    grid.replaceChildren();
    grid.classList.toggle('hidden', scriptPages.length === 0);

    scriptPages.forEach((pg, idx) => {
      const card = document.createElement('div');
      card.className = 'rounded-xl bg-black/45 border border-white/12 p-1.5 space-y-1.5 flex flex-col';

      const imgWrap = document.createElement('div');
      imgWrap.className = 'relative aspect-[3/4] rounded-lg overflow-hidden bg-black/60';
      const img = document.createElement('img');
      img.src = pg.previewUrl;
      img.alt = `Answer script page ${idx + 1}`;
      img.className = 'w-full h-full object-cover';
      const numTag = document.createElement('span');
      numTag.className = 'absolute top-1.5 left-1.5 px-1.5 py-0.5 rounded bg-black/80 border border-white/15 font-mono tabular-nums text-[10px] font-bold text-[#f4f5f4]';
      numTag.textContent = `P${idx + 1}`;
      imgWrap.appendChild(img);
      imgWrap.appendChild(numTag);

      const controls = document.createElement('div');
      controls.className = 'flex items-center justify-between gap-1';

      const leftBtns = document.createElement('div');
      leftBtns.className = 'flex items-center gap-1';

      const prevBtn = document.createElement('button');
      prevBtn.type = 'button';
      prevBtn.disabled = idx === 0;
      prevBtn.className = 'w-6 h-6 rounded bg-white/[0.06] hover:bg-white/15 disabled:opacity-30 text-[11px] font-bold text-[#f4f5f4]';
      prevBtn.textContent = '\u2190';
      prevBtn.title = 'Move page earlier';
      prevBtn.addEventListener('click', () => {
        if (idx <= 0) return;
        const tmp = scriptPages[idx - 1];
        scriptPages[idx - 1] = scriptPages[idx];
        scriptPages[idx] = tmp;
        renderScriptThumbnails();
      });

      const nextBtn = document.createElement('button');
      nextBtn.type = 'button';
      nextBtn.disabled = idx === scriptPages.length - 1;
      nextBtn.className = 'w-6 h-6 rounded bg-white/[0.06] hover:bg-white/15 disabled:opacity-30 text-[11px] font-bold text-[#f4f5f4]';
      nextBtn.textContent = '\u2192';
      nextBtn.title = 'Move page later';
      nextBtn.addEventListener('click', () => {
        if (idx >= scriptPages.length - 1) return;
        const tmp = scriptPages[idx + 1];
        scriptPages[idx + 1] = scriptPages[idx];
        scriptPages[idx] = tmp;
        renderScriptThumbnails();
      });

      leftBtns.appendChild(prevBtn);
      leftBtns.appendChild(nextBtn);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'px-1.5 h-6 rounded bg-rose-500/15 hover:bg-rose-500/25 text-[10px] font-semibold text-rose-300';
      delBtn.textContent = 'Remove';
      delBtn.addEventListener('click', () => {
        scriptPages.splice(idx, 1);
        renderScriptThumbnails();
        renderQuotaAndStarterPack();
      });

      controls.appendChild(leftBtns);
      controls.appendChild(delBtn);

      card.appendChild(imgWrap);
      card.appendChild(controls);
      grid.appendChild(card);
    });
  }

  function renderQuotaAndStarterPack() {
    const c = core();
    const signedIn = Boolean(c.state.user);

    const lockGate = document.getElementById('evalLockGate');
    const studio = document.getElementById('evalSignedInStudio');
    const quotaPill = document.getElementById('evalQuotaPill');
    const cooldownPill = document.getElementById('evalCooldownPill');
    const submitBtn = document.getElementById('evalSubmitBtn');
    const loadingBox = document.getElementById('evalLoadingBox');

    if (lockGate) lockGate.classList.toggle('hidden', signedIn);
    if (studio) studio.classList.toggle('hidden', !signedIn);
    if (loadingBox) loadingBox.classList.toggle('hidden', !evalSubmitting);

    // Starter Pack card
    const packCard = document.getElementById('starterPackCard');
    const walletBadge = document.getElementById('starterPackWalletBadge');
    const buyBtn = document.getElementById('starterPackBuyBtn');
    const statusNote = document.getElementById('starterPackStatusNote');

    if (walletBadge) {
      walletBadge.classList.toggle('hidden', !signedIn);
      if (signedIn) {
        walletBadge.textContent = `Pack Balance: ${wallet.paperCredits} papers \u2022 ${wallet.evalCredits} checks`;
      }
    }

    const freeExhausted = signedIn && (evalQuota.remaining <= 0 || evalQuota.globalExhausted);
    if (packCard) {
      packCard.classList.toggle('starter-pack-card--highlight', Boolean(freeExhausted && wallet.evalCredits <= 0));
    }

    if (buyBtn) {
      if (!signedIn) {
        buyBtn.disabled = false;
        buyBtn.textContent = 'Sign in to Unlock \u2014 \u20B947';
      } else if (!checkoutEnabled) {
        buyBtn.disabled = true;
        buyBtn.textContent = 'UPI Checkout Launching Soon';
      } else {
        buyBtn.disabled = billingRedirecting;
        buyBtn.textContent = billingRedirecting
          ? 'Opening Razorpay UPI...'
          : 'Unlock Starter Pack \u2014 \u20B947 (UPI)';
      }
    }

    if (statusNote) {
      statusNote.textContent = !signedIn || checkoutEnabled
        ? 'Instant UPI activation \u00B7 Credits never expire'
        : 'Free daily checks are active \u00B7 Paid UPI top-ups activating soon';
    }

    if (!signedIn) return;

    const cooldownRem = getRemainingCooldownSeconds();

    if (quotaPill) {
      const packPart = wallet.evalCredits > 0 ? ` \u2022 Pack: ${wallet.evalCredits} checks left` : '';
      if (evalQuota.globalExhausted) {
        quotaPill.textContent = `Free daily pool full${packPart}`;
      } else {
        quotaPill.textContent = `${evalQuota.remaining}/${evalQuota.limit} free checks today${packPart}`;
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

    const hasQp = qpMode === 'podha'
      ? Boolean(selectedPodhaPaperId)
      : Boolean(uploadedQpText || uploadedQpImages.length > 0);
    const hasScript = scriptPages.length > 0;
    const quotaDepleted = evalQuota.remaining <= 0 && !evalQuota.globalExhausted && wallet.evalCredits <= 0;
    const poolBlocked = evalQuota.globalExhausted && wallet.evalCredits <= 0;

    if (submitBtn) {
      submitBtn.disabled = evalSubmitting || cooldownRem > 0 || !hasQp || !hasScript || quotaDepleted || poolBlocked;
      submitBtn.textContent = evalSubmitting ? 'Evaluating Script...' : 'Evaluate Answer Script';
    }
  }

  function buildPracticeWeakChaptersHref(subjectName, chaptersArr) {
    const subjId = findSubjectIdByName(subjectName);
    const params = new URLSearchParams();
    if (subjId) params.set('subject', subjId);
    if (Array.isArray(chaptersArr) && chaptersArr.length > 0) {
      params.set('chapters', chaptersArr.slice(0, 10).join('|'));
    }
    return `/papers?${params.toString()}`;
  }

  /**
   * Renders the Checked Script Report into #evalReportMount using 100% XSS-safe
   * createElement / createElementNS + textContent (zero innerHTML).
   */
  function renderEvaluationReport(report, billingSource = 'free') {
    const section = document.getElementById('evalReportSection');
    const mount = document.getElementById('evalReportMount');
    if (!section || !mount || !report) return;

    activeReport = report;
    section.classList.remove('hidden');
    mount.replaceChildren();

    // 1. Top Score & Examiner Summary Hero
    const hero = document.createElement('div');
    hero.className = 'flex flex-col lg:flex-row lg:items-center justify-between gap-5 pb-5 border-b border-white/10';

    const scoreLeft = document.createElement('div');
    scoreLeft.className = 'flex items-center gap-4';

    // Crisp SVG Score Ring
    const pct = Math.min(100, Math.max(0, Number(report.percentage) || 0));
    const radius = 34;
    const circum = 2 * Math.PI * radius;
    const dashOffset = circum - (pct / 100) * circum;

    const ringWrap = document.createElement('div');
    ringWrap.className = 'relative w-20 h-20 flex items-center justify-center shrink-0';
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 84 84');
    svg.setAttribute('class', 'w-20 h-20 -rotate-90');

    const bgCircle = document.createElementNS(SVG_NS, 'circle');
    bgCircle.setAttribute('cx', '42');
    bgCircle.setAttribute('cy', '42');
    bgCircle.setAttribute('r', String(radius));
    bgCircle.setAttribute('fill', 'none');
    bgCircle.setAttribute('stroke', 'rgba(255,255,255,0.10)');
    bgCircle.setAttribute('stroke-width', '6');

    const fgCircle = document.createElementNS(SVG_NS, 'circle');
    fgCircle.setAttribute('cx', '42');
    fgCircle.setAttribute('cy', '42');
    fgCircle.setAttribute('r', String(radius));
    fgCircle.setAttribute('fill', 'none');
    fgCircle.setAttribute('stroke', pct >= 75 ? '#14b8a6' : (pct >= 50 ? '#38bdf8' : '#fbbf24'));
    fgCircle.setAttribute('stroke-width', '6');
    fgCircle.setAttribute('stroke-linecap', 'round');
    fgCircle.setAttribute('stroke-dasharray', String(circum.toFixed(2)));
    fgCircle.setAttribute('stroke-dashoffset', String(dashOffset.toFixed(2)));

    svg.appendChild(bgCircle);
    svg.appendChild(fgCircle);

    const ringLabel = document.createElement('span');
    ringLabel.className = 'absolute font-mono tabular-nums text-sm font-extrabold text-[#f4f5f4]';
    ringLabel.textContent = `${pct.toFixed(1)}%`;
    ringWrap.appendChild(svg);
    ringWrap.appendChild(ringLabel);

    const titleMeta = document.createElement('div');
    titleMeta.className = 'space-y-1.5 min-w-0';

    const pillRow = document.createElement('div');
    pillRow.className = 'flex flex-wrap items-center gap-1.5';

    const subjPill = document.createElement('span');
    subjPill.className = 'px-2.5 py-0.5 rounded-full bg-[#14b8a6]/15 border border-[#14b8a6]/35 text-[10px] font-mono font-bold uppercase text-[#2dd4bf]';
    subjPill.textContent = String(report.subject || 'ICSE');

    const confMap = {
      high: { text: 'High Readability', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30' },
      medium: { text: 'Medium Readability', cls: 'bg-amber-500/15 text-amber-300 border-amber-400/30' },
      low: { text: 'Low Readability (Blurry Scan)', cls: 'bg-rose-500/15 text-rose-300 border-rose-400/30' }
    };
    const confInfo = confMap[report.readabilityConfidence] || confMap.medium;
    const confPill = document.createElement('span');
    confPill.className = `px-2.5 py-0.5 rounded-full border text-[10px] font-mono font-semibold ${confInfo.cls}`;
    confPill.textContent = confInfo.text;

    const srcPill = document.createElement('span');
    srcPill.className = 'px-2.5 py-0.5 rounded-full bg-white/[0.06] border border-white/10 text-[10px] font-mono text-[#a1a7a5]';
    srcPill.textContent = billingSource === 'paid' ? 'Starter Pack Credit' : 'AI Estimated CISCE Score';

    pillRow.appendChild(subjPill);
    pillRow.appendChild(confPill);
    pillRow.appendChild(srcPill);

    const h3 = document.createElement('h3');
    h3.className = 'text-lg sm:text-xl font-bold text-[#f4f5f4] leading-snug';
    h3.textContent = String(report.paperTitle || 'Checked Answer Script');

    const marksLine = document.createElement('div');
    marksLine.className = 'font-mono tabular-nums text-sm font-bold text-[#2dd4bf]';
    marksLine.textContent = `Awarded: ${report.awardedMarks} / ${report.maxMarks} Marks`;

    titleMeta.appendChild(pillRow);
    titleMeta.appendChild(h3);
    titleMeta.appendChild(marksLine);

    scoreLeft.appendChild(ringWrap);
    scoreLeft.appendChild(titleMeta);

    const summaryBox = document.createElement('div');
    summaryBox.className = 'lg:max-w-md rounded-2xl bg-white/[0.03] border border-white/10 p-3.5 space-y-1';
    const sumHead = document.createElement('div');
    sumHead.className = 'text-[10.5px] font-mono uppercase tracking-wider text-[#6d7572]';
    sumHead.textContent = 'Chief Examiner Remarks';
    const sumBody = document.createElement('p');
    sumBody.className = 'text-xs text-[#d5dad8] leading-relaxed';
    sumBody.textContent = String(report.examinerSummary || '');
    summaryBox.appendChild(sumHead);
    summaryBox.appendChild(sumBody);

    hero.appendChild(scoreLeft);
    hero.appendChild(summaryBox);
    mount.appendChild(hero);

    // 2. Section A vs Section B Comparison Bars
    const secGrid = document.createElement('div');
    secGrid.className = 'grid grid-cols-1 md:grid-cols-2 gap-3.5';
    const sb = report.sectionBreakdown || {};

    [['Section A (Compulsory Core)', sb.sectionA, '#2dd4bf'], ['Section B (Structured Long Answers)', sb.sectionB, '#38bdf8']].forEach(([label, stat, color]) => {
      const sCard = document.createElement('div');
      sCard.className = 'rounded-2xl bg-white/[0.03] border border-white/10 p-4 space-y-2.5';
      const hasMax = stat && Number(stat.max) > 0;
      const sPct = hasMax ? Math.min(100, Math.max(0, Number(stat.percentage) || 0)) : 0;

      const topRow = document.createElement('div');
      topRow.className = 'flex items-center justify-between gap-2';
      const lbl = document.createElement('span');
      lbl.className = 'text-xs font-bold text-[#f4f5f4]';
      lbl.textContent = label;
      const scoreTxt = document.createElement('span');
      scoreTxt.className = 'font-mono tabular-nums text-xs font-bold text-[#f4f5f4]';
      scoreTxt.textContent = hasMax ? `${stat.awarded} / ${stat.max} (${sPct.toFixed(1)}%)` : 'Not in this paper';
      topRow.appendChild(lbl);
      topRow.appendChild(scoreTxt);

      const track = document.createElement('div');
      track.className = 'h-2 rounded-full bg-white/10 overflow-hidden';
      const fill = document.createElement('div');
      fill.className = 'h-full rounded-full transition-all';
      fill.style.width = `${sPct}%`;
      fill.style.backgroundColor = color;
      track.appendChild(fill);

      const note = document.createElement('p');
      note.className = 'text-[11.5px] text-[#a1a7a5] leading-relaxed';
      note.textContent = hasMax && stat.notes ? String(stat.notes) : 'No separate questions recorded in this section.';

      sCard.appendChild(topRow);
      sCard.appendChild(track);
      sCard.appendChild(note);
      secGrid.appendChild(sCard);
    });
    mount.appendChild(secGrid);

    // 3. Mistake Types Breakdown + Repeated Patterns + Weak Chapters Action
    const diagGrid = document.createElement('div');
    diagGrid.className = 'grid grid-cols-1 lg:grid-cols-2 gap-3.5';

    const mistakeCard = document.createElement('div');
    mistakeCard.className = 'rounded-2xl bg-white/[0.03] border border-white/10 p-4 space-y-3';
    const mTitle = document.createElement('div');
    mTitle.className = 'text-xs font-mono uppercase tracking-wider text-[#a1a7a5]';
    mTitle.textContent = 'Mistake Types Detected';
    mistakeCard.appendChild(mTitle);

    const chipsWrap = document.createElement('div');
    chipsWrap.className = 'flex flex-wrap gap-2';
    const mb = report.mistakeBreakdown || {};
    Object.keys(MISTAKE_LABELS).filter(k => k !== 'none').forEach(key => {
      const count = Math.max(0, Math.floor(Number(mb[key]) || 0));
      const chip = document.createElement('div');
      chip.className = count > 0
        ? 'px-3 py-1.5 rounded-xl bg-amber-500/12 border border-amber-400/30 text-xs font-semibold text-amber-200 flex items-center gap-2'
        : 'px-3 py-1.5 rounded-xl bg-white/[0.03] border border-white/[0.08] text-xs text-[#6d7572] flex items-center gap-2';
      const nameSpan = document.createElement('span');
      nameSpan.textContent = MISTAKE_LABELS[key];
      const numSpan = document.createElement('span');
      numSpan.className = 'font-mono tabular-nums font-bold';
      numSpan.textContent = String(count);
      chip.appendChild(nameSpan);
      chip.appendChild(numSpan);
      chipsWrap.appendChild(chip);
    });
    mistakeCard.appendChild(chipsWrap);

    if (Array.isArray(report.repeatedPatterns) && report.repeatedPatterns.length > 0) {
      const patList = document.createElement('ul');
      patList.className = 'list-disc pl-4 space-y-1 text-xs text-[#c7cdcb] pt-1';
      report.repeatedPatterns.forEach(pat => {
        const li = document.createElement('li');
        li.textContent = String(pat);
        patList.appendChild(li);
      });
      mistakeCard.appendChild(patList);
    }

    const weakCard = document.createElement('div');
    weakCard.className = 'rounded-2xl bg-white/[0.03] border border-white/10 p-4 flex flex-col justify-between gap-3';
    const weakTop = document.createElement('div');
    weakTop.className = 'space-y-2.5';
    const wTitle = document.createElement('div');
    wTitle.className = 'text-xs font-mono uppercase tracking-wider text-[#a1a7a5]';
    wTitle.textContent = 'Chapters Needing Targeted Practice';
    weakTop.appendChild(wTitle);

    const weakChapters = Array.isArray(report.weakChapters) ? report.weakChapters : [];
    const wPills = document.createElement('div');
    wPills.className = 'flex flex-wrap gap-1.5';
    if (weakChapters.length === 0) {
      const cleanMsg = document.createElement('span');
      cleanMsg.className = 'text-xs text-emerald-300';
      cleanMsg.textContent = 'Strong mastery across tested chapters!';
      wPills.appendChild(cleanMsg);
    } else {
      weakChapters.forEach(ch => {
        const p = document.createElement('span');
        p.className = 'px-2.5 py-1 rounded-full bg-rose-500/12 border border-rose-400/30 text-xs font-semibold text-rose-200';
        p.textContent = String(ch);
        wPills.appendChild(p);
      });
    }
    weakTop.appendChild(wPills);
    weakCard.appendChild(weakTop);

    if (weakChapters.length > 0) {
      const practiceLink = document.createElement('a');
      practiceLink.href = buildPracticeWeakChaptersHref(report.subject, weakChapters);
      practiceLink.className = 'px-4 min-h-[40px] rounded-xl btn-ink-primary text-xs font-semibold inline-flex items-center justify-center gap-1.5 lg-spring';
      practiceLink.textContent = 'Generate Practice Paper on Weak Chapters \u2192';
      weakCard.appendChild(practiceLink);
    }

    diagGrid.appendChild(mistakeCard);
    diagGrid.appendChild(weakCard);
    mount.appendChild(diagGrid);

    // 4. Question-by-Question Review with Filter Chips
    const qSection = document.createElement('div');
    qSection.className = 'space-y-3.5 pt-2';

    const qHeader = document.createElement('div');
    qHeader.className = 'flex flex-wrap items-center justify-between gap-2';
    const qHeading = document.createElement('h4');
    qHeading.className = 'text-sm sm:text-base font-bold text-[#f4f5f4]';
    qHeading.textContent = 'Question-by-Question Examiner Review';

    const filterWrap = document.createElement('div');
    filterWrap.className = 'flex flex-wrap items-center gap-1.5';
    const questions = Array.isArray(report.questions) ? report.questions : [];

    const filterDefs = [
      ['all', `All (${questions.length})`],
      ['lost', `Lost Marks (${questions.filter(q => q.awardedMarks < q.maxMarks).length})`],
      ['partial', `Partial (${questions.filter(q => q.status === 'partial').length})`],
      ['correct', `Full Marks (${questions.filter(q => q.awardedMarks >= q.maxMarks).length})`]
    ];

    const qListEl = document.createElement('div');
    qListEl.className = 'space-y-2.5';

    const renderFilteredQuestions = () => {
      filterWrap.replaceChildren();
      filterDefs.forEach(([fKey, fLabel]) => {
        const active = activeQuestionFilter === fKey;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = active
          ? 'px-3 py-1 rounded-full text-xs font-semibold lg-pill-active lg-spring'
          : 'px-3 py-1 rounded-full text-xs font-semibold obs-chip lg-spring';
        btn.textContent = fLabel;
        btn.addEventListener('click', () => {
          activeQuestionFilter = fKey;
          renderFilteredQuestions();
        });
        filterWrap.appendChild(btn);
      });

      qListEl.replaceChildren();
      const filtered = questions.filter(q => {
        if (activeQuestionFilter === 'lost') return q.awardedMarks < q.maxMarks;
        if (activeQuestionFilter === 'partial') return q.status === 'partial';
        if (activeQuestionFilter === 'correct') return q.awardedMarks >= q.maxMarks;
        return true;
      });

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'text-xs text-[#6d7572] py-4 text-center';
        empty.textContent = 'No questions match this filter.';
        qListEl.appendChild(empty);
        return;
      }

      filtered.forEach(q => {
        const full = q.awardedMarks >= q.maxMarks;
        const zero = q.awardedMarks <= 0;
        const card = document.createElement('div');
        card.className = 'rounded-2xl bg-white/[0.03] border border-white/10 p-4 space-y-2.5';

        const headRow = document.createElement('div');
        headRow.className = 'flex flex-wrap items-center justify-between gap-2';

        const leftInfo = document.createElement('div');
        leftInfo.className = 'flex flex-wrap items-center gap-2';

        const qNum = document.createElement('span');
        qNum.className = 'font-mono text-xs font-bold text-[#f4f5f4]';
        qNum.textContent = String(q.questionNumber || 'Q');

        const chTag = document.createElement('span');
        chTag.className = 'px-2 py-0.5 rounded-md bg-white/[0.05] border border-white/10 text-[10.5px] text-[#a1a7a5]';
        chTag.textContent = `${q.section || 'Section'} \u00B7 ${q.chapter || report.subject}`;

        leftInfo.appendChild(qNum);
        leftInfo.appendChild(chTag);

        if (!full && q.mistakeType && q.mistakeType !== 'none') {
          const mTag = document.createElement('span');
          mTag.className = 'px-2 py-0.5 rounded-md bg-amber-500/12 border border-amber-400/30 text-[10.5px] font-semibold text-amber-200';
          mTag.textContent = MISTAKE_LABELS[q.mistakeType] || q.mistakeType;
          leftInfo.appendChild(mTag);
        }

        const scoreBadge = document.createElement('span');
        scoreBadge.className = full
          ? 'px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-400/35 font-mono tabular-nums text-xs font-bold text-emerald-300'
          : (zero
              ? 'px-2.5 py-0.5 rounded-full bg-rose-500/15 border border-rose-400/35 font-mono tabular-nums text-xs font-bold text-rose-300'
              : 'px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/35 font-mono tabular-nums text-xs font-bold text-amber-200');
        scoreBadge.textContent = `${q.awardedMarks} / ${q.maxMarks}`;

        headRow.appendChild(leftInfo);
        headRow.appendChild(scoreBadge);
        card.appendChild(headRow);

        const fb = document.createElement('p');
        fb.className = 'text-xs text-[#e2e8f0] leading-relaxed';
        fb.textContent = String(q.feedback || '');
        card.appendChild(fb);

        const detailsToggle = document.createElement('button');
        detailsToggle.type = 'button';
        detailsToggle.className = 'text-[11px] font-semibold text-[#2dd4bf] hover:underline';
        detailsToggle.textContent = full ? 'Show written summary & model point' : 'Show written summary, missing keywords & model answer';

        const detailsBox = document.createElement('div');
        detailsBox.className = 'hidden pt-2 border-t border-white/10 space-y-2 text-xs';

        if (q.studentAnswerSummary) {
          const wrote = document.createElement('div');
          const wLbl = document.createElement('span');
          wLbl.className = 'font-semibold text-[#a1a7a5]';
          wLbl.textContent = 'What you wrote: ';
          const wVal = document.createElement('span');
          wVal.className = 'text-[#d5dad8]';
          wVal.textContent = String(q.studentAnswerSummary);
          wrote.appendChild(wLbl);
          wrote.appendChild(wVal);
          detailsBox.appendChild(wrote);
        }

        if (Array.isArray(q.missingKeywords) && q.missingKeywords.length > 0) {
          const kwRow = document.createElement('div');
          kwRow.className = 'flex flex-wrap items-center gap-1.5';
          const kwLbl = document.createElement('span');
          kwLbl.className = 'font-semibold text-rose-300';
          kwLbl.textContent = 'Missing CISCE Keywords:';
          kwRow.appendChild(kwLbl);
          q.missingKeywords.forEach(kw => {
            const kChip = document.createElement('span');
            kChip.className = 'px-2 py-0.5 rounded bg-rose-500/15 border border-rose-400/30 font-mono text-[11px] text-rose-200';
            kChip.textContent = String(kw);
            kwRow.appendChild(kChip);
          });
          detailsBox.appendChild(kwRow);
        }

        if (q.modelAnswerSnippet) {
          const modRow = document.createElement('div');
          modRow.className = 'rounded-xl bg-[#14b8a6]/[0.08] border border-[#14b8a6]/25 p-2.5';
          const mLbl = document.createElement('span');
          mLbl.className = 'font-semibold text-[#2dd4bf]';
          mLbl.textContent = 'CISCE Model Point: ';
          const mVal = document.createElement('span');
          mVal.className = 'text-[#e6eeeb]';
          mVal.textContent = String(q.modelAnswerSnippet);
          modRow.appendChild(mLbl);
          modRow.appendChild(mVal);
          detailsBox.appendChild(modRow);
        }

        let expanded = !full;
        detailsBox.classList.toggle('hidden', !expanded);
        detailsToggle.textContent = expanded ? 'Hide details' : 'Show details & model point';
        detailsToggle.addEventListener('click', () => {
          expanded = !expanded;
          detailsBox.classList.toggle('hidden', !expanded);
          detailsToggle.textContent = expanded ? 'Hide details' : 'Show details & model point';
        });

        card.appendChild(detailsToggle);
        card.appendChild(detailsBox);
        qListEl.appendChild(card);
      });
    };

    renderFilteredQuestions();
    qHeader.appendChild(qHeading);
    qHeader.appendChild(filterWrap);
    qSection.appendChild(qHeader);
    qSection.appendChild(qListEl);
    mount.appendChild(qSection);
  }

  /**
   * Builds a lightweight responsive inline SVG chart plotting Overall %, Section A %, and Section B % across tests.
   */
  function buildSectionTrendSvg(trendSeries) {
    const W = 640;
    const H = 210;
    const padL = 40;
    const padR = 20;
    const padT = 18;
    const padB = 34;
    const plotW = W - padL - padR;
    const plotH = H - padT - padB;

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
    svg.setAttribute('class', 'w-full h-auto overflow-visible');
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'Score trajectory across evaluated tests');

    // Gridlines 0, 25, 50, 75, 100%
    [0, 25, 50, 75, 100].forEach(val => {
      const y = padT + plotH - (val / 100) * plotH;
      const line = document.createElementNS(SVG_NS, 'line');
      line.setAttribute('x1', String(padL));
      line.setAttribute('x2', String(W - padR));
      line.setAttribute('y1', String(y));
      line.setAttribute('y2', String(y));
      line.setAttribute('stroke', 'rgba(255,255,255,0.08)');
      line.setAttribute('stroke-width', '1');
      svg.appendChild(line);

      const lbl = document.createElementNS(SVG_NS, 'text');
      lbl.setAttribute('x', String(padL - 8));
      lbl.setAttribute('y', String(y + 3.5));
      lbl.setAttribute('text-anchor', 'end');
      lbl.setAttribute('fill', '#6d7572');
      lbl.setAttribute('font-size', '10');
      lbl.setAttribute('font-family', 'ui-monospace, monospace');
      lbl.textContent = `${val}%`;
      svg.appendChild(lbl);
    });

    const n = trendSeries.length;
    const xAt = (idx) => (n === 1 ? padL + plotW / 2 : padL + (idx / (n - 1)) * plotW);
    const yAt = (pct) => padT + plotH - (Math.min(100, Math.max(0, pct)) / 100) * plotH;

    const seriesDefs = [
      { key: 'sectionAPct', color: '#2dd4bf', width: '1.8', dash: '4 3', label: 'Section A' },
      { key: 'sectionBPct', color: '#38bdf8', width: '1.8', dash: '', label: 'Section B' },
      { key: 'overallPct', color: '#f4f5f4', width: '2.5', dash: '', label: 'Overall' }
    ];

    seriesDefs.forEach(sDef => {
      const pts = [];
      trendSeries.forEach((pt, idx) => {
        const val = pt[sDef.key];
        if (typeof val === 'number' && Number.isFinite(val)) {
          pts.push({ x: xAt(idx), y: yAt(val), val, title: pt.paperTitle, idx });
        }
      });

      if (pts.length >= 2) {
        const poly = document.createElementNS(SVG_NS, 'polyline');
        poly.setAttribute('fill', 'none');
        poly.setAttribute('stroke', sDef.color);
        poly.setAttribute('stroke-width', sDef.width);
        if (sDef.dash) poly.setAttribute('stroke-dasharray', sDef.dash);
        poly.setAttribute('points', pts.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' '));
        svg.appendChild(poly);
      }

      pts.forEach(p => {
        const dot = document.createElementNS(SVG_NS, 'circle');
        dot.setAttribute('cx', p.x.toFixed(1));
        dot.setAttribute('cy', p.y.toFixed(1));
        dot.setAttribute('r', sDef.key === 'overallPct' ? '4' : '3');
        dot.setAttribute('fill', sDef.color);
        const tip = document.createElementNS(SVG_NS, 'title');
        tip.textContent = `Test ${p.idx + 1} (${p.title}) — ${sDef.label}: ${p.val}%`;
        dot.appendChild(tip);
        svg.appendChild(dot);
      });
    });

    // X-axis test labels
    trendSeries.forEach((pt, idx) => {
      if (n > 10 && idx % 2 !== 0 && idx !== n - 1) return;
      const t = document.createElementNS(SVG_NS, 'text');
      t.setAttribute('x', xAt(idx).toFixed(1));
      t.setAttribute('y', String(H - 10));
      t.setAttribute('text-anchor', 'middle');
      t.setAttribute('fill', '#a1a7a5');
      t.setAttribute('font-size', '10');
      t.setAttribute('font-family', 'ui-monospace, monospace');
      t.textContent = `T${idx + 1}`;
      svg.appendChild(t);
    });

    return svg;
  }

  function renderAnalyticsDashboard() {
    const mount = document.getElementById('evalAnalyticsMount');
    if (!mount) return;
    mount.replaceChildren();

    const c = core();
    if (!c.state.user) {
      const msg = document.createElement('div');
      msg.className = 'text-xs text-[#6d7572] py-6 text-center';
      msg.textContent = 'Sign in free with Google to track your Section A vs B score trajectory and recurring mistake patterns across tests.';
      mount.appendChild(msg);
      return;
    }

    if (!analyticsData || analyticsData.totalTests === 0) {
      const empty = document.createElement('div');
      empty.className = 'rounded-2xl bg-white/[0.02] border border-white/10 p-6 text-center space-y-1';
      const h = document.createElement('div');
      h.className = 'text-sm font-bold text-[#f4f5f4]';
      h.textContent = 'No evaluated scripts recorded yet';
      const p = document.createElement('p');
      p.className = 'text-xs text-[#a1a7a5]';
      p.textContent = 'Evaluate your first handwritten test above to see Section A vs B trends, improvement delta, and repeated CISCE mistake types.';
      empty.appendChild(h);
      empty.appendChild(p);
      mount.appendChild(empty);
      return;
    }

    // 1. Summary Metric Tiles
    const statsGrid = document.createElement('div');
    statsGrid.className = 'grid grid-cols-2 lg:grid-cols-4 gap-3';

    const deltaVal = analyticsData.improvementDelta;
    const deltaText = deltaVal === null
      ? 'Need 2+ tests'
      : `${deltaVal >= 0 ? '+' : ''}${deltaVal.toFixed(1)}%`;

    [
      ['Tests Checked', String(analyticsData.totalTests), 'text-[#f4f5f4]'],
      ['Average Score', `${analyticsData.averagePercentage.toFixed(1)}%`, 'text-[#f4f5f4]'],
      ['Latest Score', `${(analyticsData.latestPercentage || 0).toFixed(1)}%`, 'text-[#2dd4bf]'],
      ['Improvement Delta', deltaText, deltaVal === null ? 'text-[#a1a7a5]' : (deltaVal >= 0 ? 'text-emerald-300' : 'text-amber-300')]
    ].forEach(([lbl, val, colorCls]) => {
      const tile = document.createElement('div');
      tile.className = 'rounded-2xl bg-white/[0.03] border border-white/10 p-3.5 space-y-1';
      const lEl = document.createElement('div');
      lEl.className = 'text-[10.5px] font-mono uppercase tracking-wider text-[#6d7572]';
      lEl.textContent = lbl;
      const vEl = document.createElement('div');
      vEl.className = `text-xl sm:text-2xl font-extrabold font-mono tabular-nums ${colorCls}`;
      vEl.textContent = val;
      tile.appendChild(lEl);
      tile.appendChild(vEl);
      statsGrid.appendChild(tile);
    });
    mount.appendChild(statsGrid);

    // 2. Inline SVG Section A vs Section B Trend Chart
    if (Array.isArray(analyticsData.sectionTrend) && analyticsData.sectionTrend.length > 0) {
      const chartCard = document.createElement('div');
      chartCard.className = 'rounded-2xl bg-white/[0.03] border border-white/10 p-4 space-y-3';

      const legendRow = document.createElement('div');
      legendRow.className = 'flex flex-wrap items-center justify-between gap-2';
      const cTitle = document.createElement('div');
      cTitle.className = 'text-xs font-bold text-[#f4f5f4]';
      cTitle.textContent = 'Score Trajectory (Overall vs Section A & Section B)';

      const legend = document.createElement('div');
      legend.className = 'flex flex-wrap items-center gap-3 text-[11px] font-mono';
      [['Overall %', '#f4f5f4'], ['Section A %', '#2dd4bf'], ['Section B %', '#38bdf8']].forEach(([name, hex]) => {
        const item = document.createElement('span');
        item.className = 'inline-flex items-center gap-1.5 text-[#c7cdcb]';
        const swatch = document.createElement('span');
        swatch.className = 'w-2.5 h-2.5 rounded-full';
        swatch.style.backgroundColor = hex;
        const txt = document.createElement('span');
        txt.textContent = name;
        item.appendChild(swatch);
        item.appendChild(txt);
        legend.appendChild(item);
      });

      legendRow.appendChild(cTitle);
      legendRow.appendChild(legend);
      chartCard.appendChild(legendRow);
      chartCard.appendChild(buildSectionTrendSvg(analyticsData.sectionTrend));
      mount.appendChild(chartCard);
    }

    // 3. Repeated Mistakes Ranked Bars + Recurring Weak Chapters
    const bottomGrid = document.createElement('div');
    bottomGrid.className = 'grid grid-cols-1 lg:grid-cols-2 gap-3.5';

    const repCard = document.createElement('div');
    repCard.className = 'rounded-2xl bg-white/[0.03] border border-white/10 p-4 space-y-3';
    const repTitle = document.createElement('div');
    repTitle.className = 'text-xs font-mono uppercase tracking-wider text-[#a1a7a5]';
    repTitle.textContent = 'Top Repeated Mistakes Across Tests';
    repCard.appendChild(repTitle);

    const mistakes = Array.isArray(analyticsData.repeatedMistakes) ? analyticsData.repeatedMistakes : [];
    if (mistakes.length === 0) {
      const clean = document.createElement('div');
      clean.className = 'text-xs text-[#6d7572]';
      clean.textContent = 'No recurring mistake deductions recorded yet.';
      repCard.appendChild(clean);
    } else {
      const maxCount = Math.max(1, mistakes[0].totalCount);
      const barsWrap = document.createElement('div');
      barsWrap.className = 'space-y-2.5';
      mistakes.forEach(m => {
        const row = document.createElement('div');
        row.className = 'space-y-1';
        const top = document.createElement('div');
        top.className = 'flex items-center justify-between text-xs';
        const lbl = document.createElement('span');
        lbl.className = 'font-semibold text-[#f4f5f4]';
        lbl.textContent = m.label;
        const meta = document.createElement('span');
        meta.className = 'font-mono tabular-nums text-[11px] text-[#a1a7a5]';
        meta.textContent = `${m.totalCount}\u00D7 (${m.affectedTests}/${analyticsData.totalTests} tests)`;
        top.appendChild(lbl);
        top.appendChild(meta);

        const track = document.createElement('div');
        track.className = 'h-1.5 rounded-full bg-white/10 overflow-hidden';
        const fill = document.createElement('div');
        fill.className = 'h-full rounded-full bg-amber-400';
        fill.style.width = `${Math.round((m.totalCount / maxCount) * 100)}%`;
        track.appendChild(fill);

        row.appendChild(top);
        row.appendChild(track);
        barsWrap.appendChild(row);
      });
      repCard.appendChild(barsWrap);
    }

    const recWeakCard = document.createElement('div');
    recWeakCard.className = 'rounded-2xl bg-white/[0.03] border border-white/10 p-4 space-y-3';
    const rwTitle = document.createElement('div');
    rwTitle.className = 'text-xs font-mono uppercase tracking-wider text-[#a1a7a5]';
    rwTitle.textContent = 'Recurring Weak Chapters';
    recWeakCard.appendChild(rwTitle);

    const recChapters = Array.isArray(analyticsData.recurringWeakChapters) ? analyticsData.recurringWeakChapters : [];
    if (recChapters.length === 0) {
      const none = document.createElement('div');
      none.className = 'text-xs text-[#6d7572]';
      none.textContent = 'No recurring weak chapters flagged across evaluated tests.';
      recWeakCard.appendChild(none);
    } else {
      const chipWrap = document.createElement('div');
      chipWrap.className = 'flex flex-wrap gap-2';
      const targetSubj = analyticsSubjectFilter !== 'all'
        ? analyticsSubjectFilter
        : (evaluationsList[0] && evaluationsList[0].subject) || 'Physics';

      recChapters.forEach(item => {
        const link = document.createElement('a');
        link.href = buildPracticeWeakChaptersHref(targetSubj, [item.chapter]);
        link.className = 'px-3 py-1.5 rounded-full bg-rose-500/12 hover:bg-rose-500/20 border border-rose-400/30 text-xs font-semibold text-rose-200 inline-flex items-center gap-1.5 lg-spring';
        const cName = document.createElement('span');
        cName.textContent = item.chapter;
        const cCnt = document.createElement('span');
        cCnt.className = 'font-mono tabular-nums text-[10.5px] text-rose-300';
        cCnt.textContent = `${item.count}\u00D7`;
        link.appendChild(cName);
        link.appendChild(cCnt);
        chipWrap.appendChild(link);
      });
      recWeakCard.appendChild(chipWrap);
    }

    bottomGrid.appendChild(repCard);
    bottomGrid.appendChild(recWeakCard);
    mount.appendChild(bottomGrid);

    // 4. Evaluated Tests History List (Re-open or Delete)
    const histSection = document.createElement('div');
    histSection.className = 'space-y-2.5 pt-2';
    const histTitle = document.createElement('div');
    histTitle.className = 'text-xs font-mono uppercase tracking-wider text-[#a1a7a5]';
    histTitle.textContent = 'Checked Script History';
    histSection.appendChild(histTitle);

    const histGrid = document.createElement('div');
    histGrid.className = 'grid grid-cols-1 md:grid-cols-2 gap-2.5';

    evaluationsList.forEach(ev => {
      const row = document.createElement('div');
      row.className = 'rounded-xl bg-white/[0.03] border border-white/10 p-3 flex items-center justify-between gap-3';

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'text-left flex-1 min-w-0 space-y-0.5';

      const tLine = document.createElement('div');
      tLine.className = 'text-xs font-bold text-[#f4f5f4] truncate';
      tLine.textContent = ev.paperTitle;

      const subLine = document.createElement('div');
      subLine.className = 'text-[11px] font-mono tabular-nums text-[#a1a7a5]';
      const shortDate = ev.createdAt ? new Date(ev.createdAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '';
      subLine.textContent = `${ev.subject} \u00B7 ${ev.awardedMarks}/${ev.maxMarks} (${ev.percentage}%) ${shortDate ? `\u00B7 ${shortDate}` : ''}`;

      openBtn.appendChild(tLine);
      openBtn.appendChild(subLine);
      openBtn.addEventListener('click', () => {
        if (!ev.evaluation) return;
        activeQuestionFilter = 'all';
        renderEvaluationReport(ev.evaluation, 'saved');
        const repSec = document.getElementById('evalReportSection');
        if (repSec) repSec.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      const isConfirming = pendingDeleteEvalId === ev.id;
      delBtn.className = isConfirming
        ? 'px-2.5 h-7 rounded-lg bg-rose-600 text-white text-[10.5px] font-bold shrink-0'
        : 'px-2.5 h-7 rounded-lg bg-white/[0.05] hover:bg-rose-500/20 text-[#a1a7a5] hover:text-rose-300 text-[10.5px] font-semibold shrink-0';
      delBtn.textContent = isConfirming ? 'Confirm?' : 'Delete';
      delBtn.addEventListener('click', async () => {
        if (pendingDeleteEvalId !== ev.id) {
          pendingDeleteEvalId = ev.id;
          renderAnalyticsDashboard();
          return;
        }
        pendingDeleteEvalId = null;
        await deleteEvaluationById(ev.id);
      });

      row.appendChild(openBtn);
      row.appendChild(delBtn);
      histGrid.appendChild(row);
    });

    histSection.appendChild(histGrid);
    mount.appendChild(histSection);
  }

  // ==========================================================================
  // API CALLS (AUTH BEARER JWT, EVALUATION, BILLING & HYDRATION)
  // ==========================================================================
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

  async function hydrateEvaluatorWorkspace(force = false) {
    const c = core();
    if (!c.state.user) {
      hydratedUserId = null;
      podhaRecentPapers = [];
      evaluationsList = [];
      analyticsData = null;
      renderPodhaPapersDropdown();
      renderQuotaAndStarterPack();
      renderAnalyticsDashboard();
      return;
    }

    if (!force && hydratedUserId === c.state.user.id) {
      renderQuotaAndStarterPack();
      return;
    }

    const token = await getVerifiedAccessToken();
    if (!token) return;

    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json'
    };

    const subjParam = analyticsSubjectFilter && analyticsSubjectFilter !== 'all'
      ? `?subject=${encodeURIComponent(analyticsSubjectFilter)}`
      : '';

    const [evalRes, paperRes, billingRes] = await Promise.all([
      fetch(`/api/ai-evaluate${subjParam}`, { method: 'GET', headers }).catch(() => null),
      fetch('/api/ai-paper', { method: 'GET', headers }).catch(() => null),
      fetch('/api/billing/status', { method: 'GET', headers }).catch(() => null)
    ]);

    hydratedUserId = c.state.user.id;

    if (paperRes && paperRes.ok) {
      const pData = await paperRes.json().catch(() => ({}));
      if (Array.isArray(pData.recentPapers)) {
        podhaRecentPapers = pData.recentPapers;
        if (podhaRecentPapers.length === 0) {
          qpMode = 'upload';
        }
      }
    }

    if (billingRes && billingRes.ok) {
      const bData = await billingRes.json().catch(() => ({}));
      checkoutEnabled = Boolean(bData.checkoutEnabled);
      if (bData.wallet) {
        applyQuotaAndWallet(null, bData.wallet);
      }
    }

    if (evalRes && evalRes.ok) {
      const eData = await evalRes.json().catch(() => ({}));
      evaluationsList = Array.isArray(eData.evaluations) ? eData.evaluations : [];
      analyticsData = eData.analytics || null;
      applyQuotaAndWallet(eData.quota, eData.wallet);
    }

    renderQpModeTabs();
    renderPodhaPapersDropdown();
    renderQuotaAndStarterPack();
    renderAnalyticsDashboard();
  }

  async function submitScriptEvaluation() {
    const c = core();
    if (!c.state.user) {
      c.showToast('Sign in free with Google to evaluate answer scripts', 'amber');
      return;
    }
    if (evalSubmitting) return;

    if (scriptPages.length === 0) {
      showEvalError('Please add at least 1 handwritten answer script photo or PDF.');
      return;
    }

    if (qpMode === 'podha' && !selectedPodhaPaperId) {
      showEvalError('Select a PoDha paper or switch Step 1 to "Upload PDF / Photos".');
      return;
    }
    if (qpMode === 'upload' && !uploadedQpText && uploadedQpImages.length === 0) {
      showEvalError('Please upload the Question Paper PDF or photos in Step 1.');
      return;
    }

    const token = await getVerifiedAccessToken();
    if (!token) {
      showEvalError('Your sign-in session expired. Please sign in again.');
      return;
    }

    const subj = getSubjectRecord(evalSubjectId);
    const titleInput = document.getElementById('evalPaperTitleInput');
    const customTitle = titleInput ? titleInput.value.trim() : '';

    evalSubmitting = true;
    showEvalError('');
    renderQuotaAndStarterPack();

    try {
      const payload = {
        subject: getSubjectDisplayName(subj),
        paperTitle: customTitle || undefined,
        sourcePaperId: qpMode === 'podha' ? selectedPodhaPaperId : undefined,
        questionPaperText: qpMode === 'upload' && uploadedQpText ? uploadedQpText : undefined,
        questionPaperImages: qpMode === 'upload' && uploadedQpImages.length > 0 ? uploadedQpImages : undefined,
        answerKeyText: qpMode === 'upload' && uploadedKeyText ? uploadedKeyText : undefined,
        answerKeyImages: qpMode === 'upload' && uploadedKeyImages.length > 0 ? uploadedKeyImages : undefined,
        answerScriptImages: scriptPages.map(pg => ({
          mimeType: pg.mimeType,
          data: pg.data
        }))
      };

      const res = await fetch('/api/ai-evaluate', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify(payload)
      });

      const data = await res.json().catch(() => ({}));
      if (data && data.quota) {
        applyQuotaAndWallet(data.quota, null);
      }

      if (!res.ok) {
        if (res.status === 429 && data && data.retryAfterSeconds) {
          startCooldownTicker(data.retryAfterSeconds);
        }
        const refundNote = data && data.creditRefunded ? ' (Your Starter Pack credit was automatically refunded.)' : '';
        showEvalError(((data && data.error) || 'Could not evaluate answer script right now.') + refundNote);
        return;
      }

      if (!data || !data.evaluation) {
        showEvalError('Received an empty evaluation response. Please try again.');
        return;
      }

      startCooldownTicker(30);
      activeQuestionFilter = 'all';
      renderEvaluationReport(data.evaluation, data.billingSource || 'free');
      c.showToast(`Script evaluated: ${data.evaluation.awardedMarks}/${data.evaluation.maxMarks} (${data.evaluation.percentage}%)`, 'emerald');

      const repSec = document.getElementById('evalReportSection');
      if (repSec) repSec.scrollIntoView({ behavior: 'smooth', block: 'start' });

      await hydrateEvaluatorWorkspace(true);
    } catch (_) {
      showEvalError('Network error while uploading answer script. Please check your connection and try again.');
    } finally {
      evalSubmitting = false;
      renderQuotaAndStarterPack();
    }
  }

  async function deleteEvaluationById(evalId) {
    const token = await getVerifiedAccessToken();
    if (!token) return;
    try {
      const res = await fetch(`/api/ai-evaluate?id=${encodeURIComponent(evalId)}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/json'
        }
      });
      if (res.ok) {
        core().showToast('Removed evaluation from history');
        await hydrateEvaluatorWorkspace(true);
      }
    } catch (_) {}
  }

  async function handleStarterPackPurchase() {
    const c = core();
    if (!c.state.user) {
      c.signInWithGoogle();
      return;
    }
    if (!checkoutEnabled || billingRedirecting) return;

    const token = await getVerifiedAccessToken();
    if (!token) {
      c.showToast('Please sign in again to continue', 'amber');
      return;
    }

    billingRedirecting = true;
    renderQuotaAndStarterPack();

    try {
      const res = await fetch('/api/billing/create-link', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify({ packId: 'starter_47' })
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.checkoutUrl) {
        c.showToast((data && data.error) || 'UPI checkout is activating soon', 'amber');
        billingRedirecting = false;
        renderQuotaAndStarterPack();
        return;
      }
      window.location.href = data.checkoutUrl;
    } catch (_) {
      c.showToast('Unable to reach payment service right now', 'amber');
      billingRedirecting = false;
      renderQuotaAndStarterPack();
    }
  }

  function initEvaluatorControls() {
    const c = core();

    const signInBtn = document.getElementById('evalSignInGateBtn');
    if (signInBtn) signInBtn.addEventListener('click', () => c.signInWithGoogle());

    const subjSel = document.getElementById('evalSubjectSelect');
    if (subjSel) {
      subjSel.addEventListener('change', () => {
        evalSubjectId = subjSel.value;
        syncTopSwitcherLinks();
      });
    }

    const modePodhaBtn = document.getElementById('evalModePodhaBtn');
    const modeUploadBtn = document.getElementById('evalModeUploadBtn');
    if (modePodhaBtn) {
      modePodhaBtn.addEventListener('click', () => {
        qpMode = 'podha';
        renderQpModeTabs();
        renderQuotaAndStarterPack();
      });
    }
    if (modeUploadBtn) {
      modeUploadBtn.addEventListener('click', () => {
        qpMode = 'upload';
        renderQpModeTabs();
        renderQuotaAndStarterPack();
      });
    }

    const podhaSel = document.getElementById('evalPodhaPaperSelect');
    if (podhaSel) {
      podhaSel.addEventListener('change', () => {
        selectedPodhaPaperId = podhaSel.value;
        const chosen = podhaRecentPapers.find(p => p.id === selectedPodhaPaperId);
        if (chosen) {
          evalSubjectId = findSubjectIdByName(chosen.subject);
          renderSubjectSelects();
        }
        renderPodhaPapersDropdown();
        renderQuotaAndStarterPack();
      });
    }

    // Mode B Question Paper upload
    const qpInput = document.getElementById('evalQpFileInput');
    const qpStatus = document.getElementById('evalQpStatusText');
    const clearQpBtn = document.getElementById('evalClearQpBtn');
    if (qpInput) {
      qpInput.addEventListener('change', async () => {
        if (!qpInput.files || qpInput.files.length === 0) return;
        if (qpStatus) qpStatus.textContent = 'Processing question paper on device...';
        try {
          const res = await processReferenceFiles(qpInput.files, MAX_REF_PAGES);
          uploadedQpText = res.text || '';
          uploadedQpImages = res.images || [];
          applyAdaptiveRecompressionIfNeeded();
          if (qpStatus) {
            qpStatus.textContent = res.mode === 'text'
              ? `Extracted digital text from ${res.pageCount} PDF page(s).`
              : `Prepared ${uploadedQpImages.length} compressed page image(s).`;
          }
          if (clearQpBtn) clearQpBtn.classList.remove('hidden');
        } catch (err) {
          uploadedQpText = '';
          uploadedQpImages = [];
          if (qpStatus) qpStatus.textContent = 'Upload failed.';
          showEvalError((err && err.message) || 'Failed to read question paper file.');
        }
        renderQuotaAndStarterPack();
      });
    }
    if (clearQpBtn) {
      clearQpBtn.addEventListener('click', () => {
        uploadedQpText = '';
        uploadedQpImages = [];
        if (qpInput) qpInput.value = '';
        if (qpStatus) qpStatus.textContent = 'No question paper uploaded yet.';
        clearQpBtn.classList.add('hidden');
        renderQuotaAndStarterPack();
      });
    }

    // Mode B Optional Answer Key upload
    const keyInput = document.getElementById('evalKeyFileInput');
    const keyStatus = document.getElementById('evalKeyStatusText');
    const clearKeyBtn = document.getElementById('evalClearKeyBtn');
    if (keyInput) {
      keyInput.addEventListener('change', async () => {
        if (!keyInput.files || keyInput.files.length === 0) return;
        if (keyStatus) keyStatus.textContent = 'Processing answer key on device...';
        try {
          const res = await processReferenceFiles(keyInput.files, MAX_REF_PAGES);
          uploadedKeyText = res.text || '';
          uploadedKeyImages = res.images || [];
          applyAdaptiveRecompressionIfNeeded();
          if (keyStatus) {
            keyStatus.textContent = res.mode === 'text'
              ? `Extracted marking scheme text (${res.pageCount} page(s)).`
              : `Prepared ${uploadedKeyImages.length} compressed answer-key page(s).`;
          }
          if (clearKeyBtn) clearKeyBtn.classList.remove('hidden');
        } catch (err) {
          uploadedKeyText = '';
          uploadedKeyImages = [];
          showEvalError((err && err.message) || 'Failed to read answer key file.');
        }
      });
    }
    if (clearKeyBtn) {
      clearKeyBtn.addEventListener('click', () => {
        uploadedKeyText = '';
        uploadedKeyImages = [];
        if (keyInput) keyInput.value = '';
        if (keyStatus) keyStatus.textContent = 'Optional \u2014 CISCE rubric used if omitted.';
        clearKeyBtn.classList.add('hidden');
      });
    }

    // Step 2 Handwritten Answer Script upload
    const scriptInput = document.getElementById('evalScriptFileInput');
    if (scriptInput) {
      scriptInput.addEventListener('change', async () => {
        if (!scriptInput.files || scriptInput.files.length === 0) return;
        try {
          await appendScriptFiles(scriptInput.files);
        } catch (err) {
          showEvalError((err && err.message) || 'Could not process answer script pages.');
        } finally {
          scriptInput.value = '';
        }
      });
    }

    const clearScriptBtn = document.getElementById('evalClearScriptBtn');
    if (clearScriptBtn) {
      clearScriptBtn.addEventListener('click', () => {
        scriptPages = [];
        renderScriptThumbnails();
        renderQuotaAndStarterPack();
      });
    }

    const submitBtn = document.getElementById('evalSubmitBtn');
    if (submitBtn) {
      submitBtn.addEventListener('click', submitScriptEvaluation);
    }

    const buyBtn = document.getElementById('starterPackBuyBtn');
    if (buyBtn) {
      buyBtn.addEventListener('click', handleStarterPackPurchase);
    }

    const analyticsFilter = document.getElementById('evalAnalyticsSubjectFilter');
    if (analyticsFilter) {
      analyticsFilter.addEventListener('change', async () => {
        analyticsSubjectFilter = analyticsFilter.value || 'all';
        await hydrateEvaluatorWorkspace(true);
      });
    }

    c.onAuthChange(() => {
      showEvalError('');
      hydrateEvaluatorWorkspace(false);
    });
  }

  document.addEventListener('DOMContentLoaded', async () => {
    const c = core();
    c.initPage('evaluate');
    if (window.PodhaChat) window.PodhaChat.init();

    const params = new URLSearchParams(window.location.search);
    if (params.get('subject')) {
      evalSubjectId = params.get('subject');
    }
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

    initEvaluatorControls();
    await c.loadSyllabus();
    renderSubjectSelects();
    renderQpModeTabs();
    renderScriptThumbnails();
    renderQuotaAndStarterPack();

    if (c.state.user) {
      await hydrateEvaluatorWorkspace(true);
    }

    if (paymentSuccess) {
      c.showToast('Payment completed! Syncing your Board Starter Pack credits...', 'emerald');
      setTimeout(() => {
        if (c.state.user) hydrateEvaluatorWorkspace(true);
      }, 2400);
    }
  });
})();
