/**
 * PoDha ICSE — Dedicated CISCE AI Answer Script Evaluator & Test Analytics (js/evaluate.js)
 *
 * Security, Completeness, Accuracy, Speed & Mobile Guarantees:
 *  - 100% XSS-safe DOM & inline SVG rendering (createElement / createElementNS + textContent ONLY; ZERO innerHTML)
 *  - Full 80-mark paper caps: up to 10 Question Paper images, 8 Answer Key images, and 16 Answer Script images
 *  - Hybrid Digital + Diagram PDF extraction (extracts text AND renders embedded-diagram pages via getOperatorList + text cues)
 *  - Zero Silent Truncation: explicit amber warning banners whenever any PDF/photo batch exceeds its page cap
 *  - Smart adaptive JPEG compression targeting <= 6.5 MB combined base64 (safely under 7.5 MB server limit):
 *      * Reference (QP / Key): 1150px @ 0.72 (steps down to 0.58 when > 6 pages or nearing cap)
 *      * Answer Script: 1450px @ 0.78 (steps down to 0.62 when nearing 6.0 MB)
 *  - Subject Auto-Detect ("auto") + filename subject hint + "Scan Coverage — X / Y Pages Read" receipt + inline "Read:" preview
 *  - Unmistakable inline error card above submit button with explicit free/paid refund confirmation & preserved thumbnails
 */
(function () {
  'use strict';

  const PDFJS_WORKER_SRC = '/vendor/pdfjs/pdf.worker.min.js';
  const SVG_NS = 'http://www.w3.org/2000/svg';

  const MAX_QP_PAGES = 10;
  const MAX_KEY_PAGES = 8;
  const MAX_SCRIPT_PAGES = 16;
  const MAX_HYBRID_DIAGRAM_PAGES = 6;

  const REF_MAX_EDGE = 1150;
  const REF_PRIMARY_QUALITY = 0.72;
  const REF_STEPDOWN_QUALITY = 0.58;

  const SCRIPT_MAX_EDGE = 1450;
  const SCRIPT_PRIMARY_QUALITY = 0.78;
  const SCRIPT_STEPDOWN_QUALITY = 0.62;

  // Multi-image (>= 9 attached images across QP + Key + Script) Vision TPM reduction tier
  const MULTI_IMAGE_TPM_COUNT_THRESHOLD = 9;
  const MULTI_REF_MAX_EDGE = 960;
  const MULTI_REF_QUALITY = 0.64;
  const MULTI_SCRIPT_MAX_EDGE = 1200;
  const MULTI_SCRIPT_QUALITY = 0.72;
  const MULTI_SCRIPT_STEPDOWN_QUALITY = 0.60;
  const MULTI_COMBINED_BASE64_THRESHOLD = Math.floor(3.8 * 1024 * 1024);

  const REF_STEPDOWN_BASE64_THRESHOLD = Math.floor(5.2 * 1024 * 1024);
  const SCRIPT_STEPDOWN_BASE64_THRESHOLD = Math.floor(6.0 * 1024 * 1024);
  const TARGET_COMBINED_BASE64_BUDGET = Math.floor(6.5 * 1024 * 1024);

  const DIAGRAM_TEXT_CUE_RE = /\b(?:diagram|figure|fig\.|labelled|labeled|study the|shown below|schematic)\b/i;

  const MISTAKE_LABELS = {
    conceptual_gap: 'Conceptual Gap',
    missing_keywords: 'Missing CISCE Keywords',
    calculation_formula: 'Calculation / Formula',
    units_diagram: 'Units / Diagram',
    misread_question: 'Misread Question',
    incomplete_step: 'Incomplete Steps',
    none: 'Full Marks'
  };

  let evalSubjectId = 'auto';
  let userManuallyPickedUploadSubject = false;
  let qpDetectedSubjectHint = '';

  let qpMode = 'podha'; // 'podha' | 'upload'
  let podhaRecentPapers = [];
  let selectedPodhaPaperId = '';

  let uploadedQpFileName = '';
  let uploadedQpText = '';
  let uploadedQpTextPageCount = 0;
  let uploadedQpPages = []; // [{ id, kind, sourcePageNumber, mimeType, data, previewUrl, canvas, recompressed }]
  let qpTruncationMsg = '';

  let uploadedKeyText = '';
  let uploadedKeyTextPageCount = 0;
  let uploadedKeyPages = []; // [{ id, kind, sourcePageNumber, mimeType, data, previewUrl, canvas, recompressed }]
  let keyTruncationMsg = '';

  // [{ id, kind, sourcePageNumber, mimeType, data, previewUrl, canvas, recompressed }]
  let scriptPages = [];
  let scriptTruncationMsg = '';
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
  let activeQuestionFilter = 'all'; // 'all' | 'correct' | 'partial' | 'incorrect' | 'unattempted'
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
    if (!subjectId || subjectId === 'auto') return null;
    const list = getSubjects();
    if (list.length === 0) return null;
    return list.find(s => s.subjectId === subjectId) || null;
  }

  function getSubjectDisplayName(subj) {
    if (!subj) return 'auto';
    const c = core();
    if (subj.subjectId === 'computer' && c.state.prepSettings && c.state.prepSettings.electiveName) {
      return c.state.prepSettings.electiveName;
    }
    return subj.name || 'Physics';
  }

  function findSubjectIdByName(name) {
    const norm = String(name || '').trim().toLowerCase();
    if (!norm || norm === 'auto') return 'auto';
    const match = getSubjects().find(s => {
      return (
        getSubjectDisplayName(s).toLowerCase() === norm ||
        String(s.name || '').toLowerCase() === norm ||
        String(s.shortName || '').toLowerCase() === norm
      );
    });
    return match ? match.subjectId : evalSubjectId;
  }

  /**
   * Detects an ICSE Class X subject hint from an uploaded Question Paper filename.
   */
  function detectSubjectHintFromFilename(rawFileName) {
    const base = String(rawFileName || '')
      .replace(/\.[a-z0-9]{2,5}$/i, '')
      .replace(/[_\-.()+[\]]+/g, ' ')
      .toLowerCase();
    if (!base.trim()) return '';

    if (/\bbiology\b|\bbio\b|\bscience\s*3\b|\bpaper\s*3\b/.test(base)) return 'Biology';
    if (/\bphysics\b|\bphy\b|\bscience\s*1\b/.test(base)) return 'Physics';
    if (/\bchemistry\b|\bchem\b|\bscience\s*2\b/.test(base)) return 'Chemistry';
    if (/\bmathematics\b|\bmaths\b|\bmath\b/.test(base)) return 'Mathematics';
    if (/\bhistory\b|\bcivics\b|\bhcg\s*1\b/.test(base)) return 'History & Civics';
    if (/\bgeography\b|\bgeo\b|\bhcg\s*2\b/.test(base)) return 'Geography';
    if (/\bcomputer\b|\bjava\b|\bcta\b/.test(base)) return 'Computer Applications';
    if (/\bliterature\b|\beng\s*lit\b|\benglish\s*2\b/.test(base)) return 'English Literature';
    if (/\benglish\b|\beng\s*lang\b/.test(base)) return 'English Language';
    if (/\bcommercial\b/.test(base)) return 'Commercial Studies';
    if (/\beconomics\b|\beco\b/.test(base)) return 'Economics';
    if (/\bhindi\b/.test(base)) return 'Hindi';
    if (/\benvironmental\b|\bevs\b/.test(base)) return 'Environmental Applications';
    return '';
  }

  function renderSubjectHintNote() {
    const hintEl = document.getElementById('evalSubjectHintNote');
    if (!hintEl) return;
    if (qpMode === 'upload' && qpDetectedSubjectHint) {
      hintEl.textContent = evalSubjectId === 'auto'
        ? `Detected hint: ${qpDetectedSubjectHint} (auto-verified from Question Paper)`
        : `Filename hint: ${qpDetectedSubjectHint}`;
      hintEl.classList.remove('hidden');
    } else {
      hintEl.textContent = '';
      hintEl.classList.add('hidden');
    }
  }

  function syncTopSwitcherLinks() {
    const q = evalSubjectId && evalSubjectId !== 'auto'
      ? `?subject=${encodeURIComponent(evalSubjectId)}`
      : '';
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

  function buildTruncationMessage(includedEnd, totalCount, includedStart = 1) {
    const end = Math.max(0, Math.floor(Number(includedEnd) || 0));
    const total = Math.max(0, Math.floor(Number(totalCount) || 0));
    const start = Math.max(1, Math.floor(Number(includedStart) || 1));
    if (total <= end || end <= 0) return '';

    const includedLabel = start === end ? `page ${end}` : `pages ${start}\u2013${end}`;
    const omittedStart = end + 1;
    const omittedLabel = omittedStart === total
      ? `page ${total} was not included`
      : `pages ${omittedStart}\u2013${total} were not included`;
    return `Attached ${includedLabel} of ${total} \u2014 ${omittedLabel}`;
  }

  function renderTruncationBanner(elId, message) {
    const el = document.getElementById(elId);
    if (!el) return;
    if (!message) {
      el.textContent = '';
      el.classList.add('hidden');
      return;
    }
    el.textContent = String(message);
    el.classList.remove('hidden');
  }

  /**
   * Renders an unmistakable inline error alert card directly above the Evaluate Answer Script button.
   * Explicitly states when a free daily check or paid Starter Pack credit was automatically refunded,
   * and preserves all uploaded/rotated thumbnails for 1-tap retry.
   */
  function showEvalError(msg, options = {}) {
    const box = document.getElementById('evalErrorBox');
    if (!box) return;
    box.replaceChildren();

    if (!msg) {
      box.classList.add('hidden');
      return;
    }

    const topRow = document.createElement('div');
    topRow.className = 'flex items-start justify-between gap-2.5';

    const heading = document.createElement('div');
    heading.className = 'font-bold text-rose-200 text-xs sm:text-[13px]';
    heading.textContent = 'Evaluation Could Not Complete';

    const dismissBtn = document.createElement('button');
    dismissBtn.type = 'button';
    dismissBtn.className = 'px-2 py-0.5 rounded-md bg-white/[0.08] hover:bg-white/15 text-[10.5px] font-semibold text-rose-100 shrink-0';
    dismissBtn.textContent = 'Dismiss';
    dismissBtn.addEventListener('click', () => showEvalError(''));

    topRow.appendChild(heading);
    topRow.appendChild(dismissBtn);
    box.appendChild(topRow);

    const bodyText = document.createElement('p');
    bodyText.className = 'text-xs text-rose-100 leading-relaxed';
    bodyText.textContent = String(msg);
    box.appendChild(bodyText);

    const errCodeStr = options && typeof options.errorCode === 'string' ? options.errorCode.trim() : '';
    const detailStr = options && typeof options.detail === 'string' ? options.detail.trim() : '';
    if (errCodeStr || detailStr) {
      const refLine = document.createElement('div');
      refLine.className = 'font-mono text-[10.5px] text-rose-200/75 break-words';
      if (errCodeStr && detailStr) {
        refLine.textContent = `Ref: ${errCodeStr} \u00B7 ${detailStr}`;
      } else {
        refLine.textContent = `Ref: ${errCodeStr || detailStr}`;
      }
      box.appendChild(refLine);
    }

    if (options && options.refunded) {
      const refundPill = document.createElement('div');
      refundPill.className = 'rounded-xl bg-emerald-500/15 border border-emerald-400/35 px-3 py-2 text-[11.5px] font-semibold text-emerald-200';
      refundPill.textContent = options.billingSource === 'paid'
        ? 'Your Starter Pack credit was automatically refunded.'
        : 'Your free daily check was automatically refunded.';
      box.appendChild(refundPill);
    }

    if (scriptPages.length > 0) {
      const retryHint = document.createElement('div');
      retryHint.className = 'text-[11px] text-rose-200/85';
      retryHint.textContent = 'Your uploaded & rotated pages are still ready above \u2014 adjust orientation (\u21BB) if needed and tap Evaluate Answer Script to retry.';
      box.appendChild(retryHint);
    }

    box.classList.remove('hidden');
    if (options && options.scrollIntoView) {
      try {
        box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      } catch (_) {}
    }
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
      // Clear any active cooldown immediately when server reports retryAfterSeconds === 0 (e.g. after auto-refund)
      if (cooldownTimerId) {
        clearInterval(cooldownTimerId);
        cooldownTimerId = null;
      }
      cooldownUntilMs = 0;
    }
    renderQuotaAndStarterPack();
  }

  // ==========================================================================
  // EXIF-AWARE COMPRESSION, 90° ROTATION & HYBRID DIGITAL+DIAGRAM PDF EXTRACTION
  // ==========================================================================
  function loadImageElementFallback(file) {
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

  /**
   * Decodes an uploaded photo while respecting EXIF camera orientation tags
   * (`createImageBitmap(file, { imageOrientation: 'from-image' })` with safe `new Image()` fallback).
   */
  async function loadOrientedDrawableFromFile(file) {
    if (typeof window !== 'undefined' && typeof window.createImageBitmap === 'function') {
      try {
        const bitmap = await window.createImageBitmap(file, { imageOrientation: 'from-image' });
        return {
          drawable: bitmap,
          width: bitmap.width,
          height: bitmap.height,
          cleanup: () => {
            try {
              if (typeof bitmap.close === 'function') bitmap.close();
            } catch (_) {}
          }
        };
      } catch (_) {
        // Fall back cleanly to HTMLImageElement if createImageBitmap options are unsupported
      }
    }

    const img = await loadImageElementFallback(file);
    return {
      drawable: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      cleanup: () => {}
    };
  }

  function renderSourceToCompressedCanvas(drawable, srcWidth, srcHeight, maxEdge) {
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

  async function renderPdfPageToCanvas(page, maxEdge) {
    const baseVp = page.getViewport({ scale: 1 });
    const fitScale = Math.min(2.2, maxEdge / Math.max(baseVp.width || 1, baseVp.height || 1));
    const vp = page.getViewport({ scale: fitScale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(vp.width));
    canvas.height = Math.max(1, Math.round(vp.height));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    return canvas;
  }

  function rotateCanvas90Clockwise(srcCanvas) {
    const w = srcCanvas.width || 1;
    const h = srcCanvas.height || 1;
    const rotated = document.createElement('canvas');
    rotated.width = h;
    rotated.height = w;
    const ctx = rotated.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, rotated.width, rotated.height);
    ctx.translate(rotated.width, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(srcCanvas, 0, 0);
    return rotated;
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

  function getTotalAttachedImageCount() {
    return uploadedQpPages.length + uploadedKeyPages.length + scriptPages.length;
  }

  function rotatePageEntryInPlace(pageEntry) {
    if (!pageEntry || !pageEntry.canvas) return;
    const rotatedCanvas = rotateCanvas90Clockwise(pageEntry.canvas);
    const isRef = pageEntry.kind === 'ref';
    const isMultiTier = getTotalAttachedImageCount() >= MULTI_IMAGE_TPM_COUNT_THRESHOLD;
    let quality;
    if (isMultiTier) {
      quality = isRef
        ? MULTI_REF_QUALITY
        : (pageEntry.multiStepdown ? MULTI_SCRIPT_STEPDOWN_QUALITY : MULTI_SCRIPT_QUALITY);
    } else {
      quality = isRef
        ? (pageEntry.recompressed ? REF_STEPDOWN_QUALITY : REF_PRIMARY_QUALITY)
        : (pageEntry.recompressed ? SCRIPT_STEPDOWN_QUALITY : SCRIPT_PRIMARY_QUALITY);
    }
    const encoded = canvasToJpegPayload(rotatedCanvas, quality);
    pageEntry.canvas = rotatedCanvas;
    pageEntry.mimeType = encoded.mimeType;
    pageEntry.data = encoded.data;
    pageEntry.previewUrl = encoded.dataUrl;
  }

  async function pdfPageHasEmbeddedRasterImage(page, pdfjs) {
    if (!page || typeof page.getOperatorList !== 'function' || !pdfjs || !pdfjs.OPS) {
      return false;
    }
    try {
      const opList = await page.getOperatorList();
      const fnArray = opList && Array.isArray(opList.fnArray) ? opList.fnArray : [];
      const targetOps = [
        pdfjs.OPS.paintImageXObject,
        pdfjs.OPS.paintInlineImageXObject,
        pdfjs.OPS.paintJpegXObject
      ].filter(code => typeof code === 'number');
      if (targetOps.length === 0) return false;
      return fnArray.some(fn => targetOps.includes(fn));
    } catch (_) {
      return false;
    }
  }

  /**
   * Processes Question Paper (maxPages = 10) or Answer Key (maxPages = 8) uploads:
   *  - Digital PDF (>= 120 non-whitespace chars): extracts text AND inspects pages 1..maxPages
   *    for embedded raster diagrams (getOperatorList) or diagram text cues, attaching up to 6
   *    diagram page JPEGs alongside the text with real PDF page numbers (P3, P5, ...).
   *  - Scanned PDF (< 120 chars): renders pages 1..maxPages at 1150px JPEG.
   *  - Multiple photos: compresses up to maxPages at 1150px JPEG.
   *  - Zero Silent Truncation: returns exact truncationWarning whenever input exceeds maxPages.
   */
  async function processReferenceFiles(fileList, maxPages) {
    const files = Array.from(fileList || []);
    if (files.length === 0) {
      return { text: '', pages: [], pageCount: 0, truncationWarning: '', mode: 'empty', fileName: '' };
    }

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
        const totalPdfPages = pdfDoc.numPages;
        const inspectCount = Math.min(totalPdfPages, maxPages);
        const truncationWarning = totalPdfPages > maxPages
          ? buildTruncationMessage(inspectCount, totalPdfPages, 1)
          : '';

        let extracted = '';
        const perPageMeta = [];

        for (let p = 1; p <= inspectCount; p++) {
          const page = await pdfDoc.getPage(p);
          const tc = await page.getTextContent();
          const pageStr = (tc.items || []).map(it => it.str || '').join(' ').replace(/\s+/g, ' ').trim();
          if (pageStr && extracted.length < 31000) {
            extracted += `[Page ${p}] ${pageStr}\n`;
          }
          perPageMeta.push({ pageNumber: p, page, pageStr });
        }

        const nonSpaceLen = extracted.replace(/\s+/g, '').length;
        if (nonSpaceLen >= 120) {
          // Hybrid Digital + Diagram PDF inspection across pages 1..inspectCount
          const diagramCandidates = [];
          for (const item of perPageMeta) {
            const hasRaster = await pdfPageHasEmbeddedRasterImage(item.page, pdfjs);
            const hasCue = DIAGRAM_TEXT_CUE_RE.test(item.pageStr);
            if (hasRaster || hasCue) {
              diagramCandidates.push({
                ...item,
                hasRaster,
                hasCue,
                priority: (hasRaster && hasCue) ? 3 : (hasCue ? 2 : 1)
              });
            }
          }

          const maxDiagramSlots = Math.min(MAX_HYBRID_DIAGRAM_PAGES, maxPages);
          const selectedDiagramMeta = diagramCandidates
            .sort((a, b) => b.priority - a.priority || a.pageNumber - b.pageNumber)
            .slice(0, maxDiagramSlots)
            .sort((a, b) => a.pageNumber - b.pageNumber);

          const diagramPages = [];
          const diagramQuality = selectedDiagramMeta.length > 6 ? REF_STEPDOWN_QUALITY : REF_PRIMARY_QUALITY;
          for (const diag of selectedDiagramMeta) {
            const canvas = await renderPdfPageToCanvas(diag.page, REF_MAX_EDGE);
            const encoded = canvasToJpegPayload(canvas, diagramQuality);
            diagramPages.push({
              id: `ref_${pageIdSeq++}`,
              kind: 'ref',
              sourcePageNumber: diag.pageNumber,
              mimeType: encoded.mimeType,
              data: encoded.data,
              previewUrl: encoded.dataUrl,
              canvas,
              recompressed: diagramQuality <= REF_STEPDOWN_QUALITY
            });
          }

          return {
            text: extracted.slice(0, 31500),
            pages: diagramPages,
            pageCount: inspectCount,
            totalInputPages: totalPdfPages,
            truncationWarning,
            mode: diagramPages.length > 0 ? 'hybrid' : 'text',
            fileName: firstPdf.name || ''
          };
        }

        // Scanned PDF (< 120 chars of selectable text) -> render up to maxPages at 1150px JPEG
        const pages = [];
        const scanQuality = inspectCount > 6 ? REF_STEPDOWN_QUALITY : REF_PRIMARY_QUALITY;
        for (const item of perPageMeta) {
          const canvas = await renderPdfPageToCanvas(item.page, REF_MAX_EDGE);
          const encoded = canvasToJpegPayload(canvas, scanQuality);
          pages.push({
            id: `ref_${pageIdSeq++}`,
            kind: 'ref',
            sourcePageNumber: item.pageNumber,
            mimeType: encoded.mimeType,
            data: encoded.data,
            previewUrl: encoded.dataUrl,
            canvas,
            recompressed: scanQuality <= REF_STEPDOWN_QUALITY
          });
        }

        return {
          text: '',
          pages,
          pageCount: inspectCount,
          totalInputPages: totalPdfPages,
          truncationWarning,
          mode: 'scanned_pdf',
          fileName: firstPdf.name || ''
        };
      } finally {
        await pdfDoc.destroy().catch(() => {});
      }
    }

    // Image files (up to maxPages, with explicit truncation notice if > maxPages selected)
    const allValidImages = files.filter(
      f => /^image\/(jpeg|png|webp)$/i.test(f.type) || /\.(jpe?g|png|webp)$/i.test(f.name)
    );
    if (allValidImages.length === 0) {
      throw new Error('Unsupported file format. Upload a PDF, JPEG, PNG, or WebP file.');
    }

    const imageFiles = allValidImages.slice(0, maxPages);
    const truncationWarning = allValidImages.length > maxPages
      ? buildTruncationMessage(imageFiles.length, allValidImages.length, 1)
      : '';
    const refQuality = imageFiles.length > 6 ? REF_STEPDOWN_QUALITY : REF_PRIMARY_QUALITY;

    const pages = [];
    for (let idx = 0; idx < imageFiles.length; idx++) {
      const imgFile = imageFiles[idx];
      const oriented = await loadOrientedDrawableFromFile(imgFile);
      try {
        const canvas = renderSourceToCompressedCanvas(oriented.drawable, oriented.width, oriented.height, REF_MAX_EDGE);
        const encoded = canvasToJpegPayload(canvas, refQuality);
        pages.push({
          id: `ref_${pageIdSeq++}`,
          kind: 'ref',
          sourcePageNumber: idx + 1,
          mimeType: encoded.mimeType,
          data: encoded.data,
          previewUrl: encoded.dataUrl,
          canvas,
          recompressed: refQuality <= REF_STEPDOWN_QUALITY
        });
      } finally {
        oriented.cleanup();
      }
    }

    return {
      text: '',
      pages,
      pageCount: pages.length,
      totalInputPages: allValidImages.length,
      truncationWarning,
      mode: 'images',
      fileName: imageFiles[0] ? imageFiles[0].name : ''
    };
  }

  function getTotalBase64Chars() {
    const qpChars = uploadedQpPages.reduce((acc, im) => acc + im.data.length, 0);
    const keyChars = uploadedKeyPages.reduce((acc, im) => acc + im.data.length, 0);
    const scriptChars = scriptPages.reduce((acc, pg) => acc + pg.data.length, 0);
    return qpChars + keyChars + scriptChars;
  }

  /**
   * Smart adaptive JPEG recompression:
   *  - Multi-image Vision TPM protection: whenever total attached images (QP + Key + Script) >= 9,
   *    auto-scales QP/Key images to maxEdge: 960px (quality 0.64) and Script images to maxEdge: 1200px
   *    (quality 0.72, stepping down to 0.60 if combined base64 exceeds 3.8 MB).
   *  - Standard (< 9 images) tier: QP/Key 1150px @ 0.72 -> 0.58; Script 1450px @ 0.78 -> 0.62.
   *  - Emergency ceiling keeps combined base64 <= 6.5 MB (safely below 7.5 MB server limit).
   */
  function applyAdaptiveRecompressionIfNeeded() {
    const stepDownList = (list, maxEdge, quality, markFlag = 'recompressed') => {
      list.forEach(pg => {
        if (pg.canvas && (!pg[markFlag] || pg.canvas.width > maxEdge || pg.canvas.height > maxEdge)) {
          const targetCanvas = (pg.canvas.width > maxEdge || pg.canvas.height > maxEdge)
            ? renderSourceToCompressedCanvas(pg.canvas, pg.canvas.width, pg.canvas.height, maxEdge)
            : pg.canvas;
          const encoded = canvasToJpegPayload(targetCanvas, quality);
          pg.canvas = targetCanvas;
          pg.data = encoded.data;
          pg.previewUrl = encoded.dataUrl;
          pg[markFlag] = true;
        }
      });
    };

    if (getTotalAttachedImageCount() >= MULTI_IMAGE_TPM_COUNT_THRESHOLD) {
      stepDownList(uploadedQpPages, MULTI_REF_MAX_EDGE, MULTI_REF_QUALITY, 'multiScaled');
      stepDownList(uploadedKeyPages, MULTI_REF_MAX_EDGE, MULTI_REF_QUALITY, 'multiScaled');
      stepDownList(scriptPages, MULTI_SCRIPT_MAX_EDGE, MULTI_SCRIPT_QUALITY, 'multiScaled');

      if (getTotalBase64Chars() > MULTI_COMBINED_BASE64_THRESHOLD) {
        stepDownList(scriptPages, MULTI_SCRIPT_MAX_EDGE, MULTI_SCRIPT_STEPDOWN_QUALITY, 'multiStepdown');
      }
    } else {
      if (uploadedQpPages.length > 6) {
        stepDownList(uploadedQpPages, REF_MAX_EDGE, REF_STEPDOWN_QUALITY);
      }
      if (uploadedKeyPages.length > 6) {
        stepDownList(uploadedKeyPages, REF_MAX_EDGE, REF_STEPDOWN_QUALITY);
      }

      if (getTotalBase64Chars() > REF_STEPDOWN_BASE64_THRESHOLD) {
        stepDownList(uploadedQpPages, REF_MAX_EDGE, REF_STEPDOWN_QUALITY);
        stepDownList(uploadedKeyPages, REF_MAX_EDGE, REF_STEPDOWN_QUALITY);
      }

      if (getTotalBase64Chars() > SCRIPT_STEPDOWN_BASE64_THRESHOLD) {
        stepDownList(scriptPages, SCRIPT_MAX_EDGE, SCRIPT_STEPDOWN_QUALITY);
      }
    }

    if (getTotalBase64Chars() > TARGET_COMBINED_BASE64_BUDGET) {
      stepDownList(uploadedQpPages, 960, 0.50, 'deepCompressed');
      stepDownList(uploadedKeyPages, 960, 0.50, 'deepCompressed');
      if (getTotalBase64Chars() > TARGET_COMBINED_BASE64_BUDGET) {
        stepDownList(scriptPages, 1200, 0.55, 'deepCompressed');
      }
    }
  }

  async function appendScriptFiles(fileList) {
    const files = Array.from(fileList || []);
    if (files.length === 0) return;

    if (scriptPages.length >= MAX_SCRIPT_PAGES) {
      scriptTruncationMsg = `Maximum ${MAX_SCRIPT_PAGES} handwritten answer script pages already attached \u2014 remove a page to add another.`;
      renderTruncationBanner('evalScriptTruncateWarn', scriptTruncationMsg);
      core().showToast(`Maximum ${MAX_SCRIPT_PAGES} handwritten pages reached`, 'amber');
      return;
    }

    showEvalError('');
    let batchAdded = 0;
    let batchTotalIncoming = 0;
    let singlePdfTruncMsg = '';

    for (const file of files) {
      if (file.type === 'application/pdf' || /\.pdf$/i.test(file.name)) {
        const pdfjs = ensurePdfJsWorker();
        if (!pdfjs) throw new Error('PDF reader module is still loading. Please retry.');
        const buf = await file.arrayBuffer();
        const pdfDoc = await pdfjs.getDocument({ data: new Uint8Array(buf) }).promise;
        try {
          const totalInPdf = pdfDoc.numPages;
          batchTotalIncoming += totalInPdf;
          const remainingSlots = Math.max(0, MAX_SCRIPT_PAGES - scriptPages.length);
          const maxToRender = Math.min(totalInPdf, remainingSlots);

          if (files.length === 1 && scriptPages.length === 0 && totalInPdf > maxToRender) {
            singlePdfTruncMsg = buildTruncationMessage(maxToRender, totalInPdf, 1);
          }

          for (let p = 1; p <= maxToRender; p++) {
            const page = await pdfDoc.getPage(p);
            const canvas = await renderPdfPageToCanvas(page, SCRIPT_MAX_EDGE);
            const encoded = canvasToJpegPayload(canvas, SCRIPT_PRIMARY_QUALITY);
            scriptPages.push({
              id: `sp_${pageIdSeq++}`,
              kind: 'script',
              sourcePageNumber: p,
              mimeType: encoded.mimeType,
              data: encoded.data,
              previewUrl: encoded.dataUrl,
              canvas,
              recompressed: false
            });
            batchAdded += 1;
          }
        } finally {
          await pdfDoc.destroy().catch(() => {});
        }
      } else if (/^image\/(jpeg|png|webp)$/i.test(file.type) || /\.(jpe?g|png|webp)$/i.test(file.name)) {
        batchTotalIncoming += 1;
        if (scriptPages.length >= MAX_SCRIPT_PAGES) continue;

        const oriented = await loadOrientedDrawableFromFile(file);
        try {
          const canvas = renderSourceToCompressedCanvas(oriented.drawable, oriented.width, oriented.height, SCRIPT_MAX_EDGE);
          const encoded = canvasToJpegPayload(canvas, SCRIPT_PRIMARY_QUALITY);
          scriptPages.push({
            id: `sp_${pageIdSeq++}`,
            kind: 'script',
            sourcePageNumber: scriptPages.length + 1,
            mimeType: encoded.mimeType,
            data: encoded.data,
            previewUrl: encoded.dataUrl,
            canvas,
            recompressed: false
          });
          batchAdded += 1;
        } finally {
          oriented.cleanup();
        }
      } else {
        throw new Error(`Unsupported file "${file.name}". Upload JPEG, PNG, WebP, or PDF.`);
      }
    }

    if (batchTotalIncoming > batchAdded) {
      scriptTruncationMsg = singlePdfTruncMsg || buildTruncationMessage(batchAdded, batchTotalIncoming, 1);
    } else if (scriptPages.length < MAX_SCRIPT_PAGES) {
      scriptTruncationMsg = '';
    }
    renderTruncationBanner('evalScriptTruncateWarn', scriptTruncationMsg);

    applyAdaptiveRecompressionIfNeeded();
    renderScriptThumbnails();
    renderReferenceThumbnails('qp');
    renderReferenceThumbnails('key');
    renderQuotaAndStarterPack();
  }

  // ==========================================================================
  // UI RENDERERS (100% XSS-SAFE DOM + INLINE SVG)
  // ==========================================================================
  function renderSubjectSelects() {
    const subjects = getSubjects();
    const sel = document.getElementById('evalSubjectSelect');
    const analyticsSel = document.getElementById('evalAnalyticsSubjectFilter');

    if (sel) {
      if (evalSubjectId !== 'auto' && subjects.length > 0 && !subjects.some(s => s.subjectId === evalSubjectId)) {
        evalSubjectId = 'auto';
      }
      sel.replaceChildren();

      const autoOpt = document.createElement('option');
      autoOpt.value = 'auto';
      autoOpt.textContent = 'Auto-detect from Question Paper (Recommended)';
      if (evalSubjectId === 'auto') autoOpt.selected = true;
      sel.appendChild(autoOpt);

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

    renderSubjectHintNote();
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
      emptyOpt.textContent = 'No saved PoDha AI papers yet \u2014 switch to "Upload PDF / Photos" or generate a paper first';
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
      opt.textContent = `${p.subject} \u2014 ${p.marks} Marks (${chCount} ch \u00B7 ${p.difficulty || 'board'})`;
      if (p.id === selectedPodhaPaperId) opt.selected = true;
      sel.appendChild(opt);
    });

    const chosen = podhaRecentPapers.find(p => p.id === selectedPodhaPaperId);
    if (chosen) {
      if (qpMode === 'podha') {
        const matchedId = findSubjectIdByName(chosen.subject);
        if (matchedId && matchedId !== 'auto') {
          evalSubjectId = matchedId;
          renderSubjectSelects();
        }
      }
      if (meta) {
        meta.textContent = `Includes official CISCE marking scheme for ${(chosen.paper && chosen.paper.title) || chosen.subject}.`;
      }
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
    renderSubjectHintNote();
  }

  function updateReferenceStatusLine(kind) {
    const isQp = kind === 'qp';
    const pages = isQp ? uploadedQpPages : uploadedKeyPages;
    const hasText = isQp ? Boolean(uploadedQpText) : Boolean(uploadedKeyText);
    const textPageCount = isQp ? uploadedQpTextPageCount : uploadedKeyTextPageCount;
    const statusEl = document.getElementById(isQp ? 'evalQpStatusText' : 'evalKeyStatusText');
    if (!statusEl) return;

    if (hasText && pages.length > 0) {
      const pageLabels = pages.map((pg, idx) => `P${pg.sourcePageNumber || (idx + 1)}`).join(', ');
      statusEl.textContent = `Extracted text from ${textPageCount} page(s) + ${pages.length} diagram page(s) attached (${pageLabels})`;
    } else if (hasText) {
      statusEl.textContent = isQp
        ? `Extracted digital text from ${textPageCount} PDF page(s).`
        : `Extracted marking scheme text (${textPageCount} page(s)).`;
    } else if (pages.length > 0) {
      const b64Chars = pages.reduce((sum, pg) => sum + pg.data.length, 0);
      statusEl.textContent = `${pages.length} page image(s) ready \u2022 ${formatBytesFromBase64Chars(b64Chars)}`;
    } else {
      statusEl.textContent = isQp
        ? 'No question paper uploaded yet.'
        : 'Optional \u2014 CISCE rubric used if omitted.';
    }
  }

  function renderReferenceThumbnails(kind) {
    const isQp = kind === 'qp';
    const pages = isQp ? uploadedQpPages : uploadedKeyPages;
    const grid = document.getElementById(isQp ? 'evalQpThumbsGrid' : 'evalKeyThumbsGrid');
    const clearBtn = document.getElementById(isQp ? 'evalClearQpBtn' : 'evalClearKeyBtn');

    if (grid) {
      grid.replaceChildren();
      grid.classList.toggle('hidden', pages.length === 0);

      pages.forEach((pg, idx) => {
        const displayPageNum = pg.sourcePageNumber || (idx + 1);
        const card = document.createElement('div');
        card.className = 'rounded-lg bg-black/50 border border-white/12 p-1.5 space-y-1 flex flex-col';

        const imgWrap = document.createElement('div');
        imgWrap.className = 'relative aspect-[3/4] rounded overflow-hidden bg-black/60';
        const img = document.createElement('img');
        img.src = pg.previewUrl;
        img.alt = `${isQp ? 'Question paper' : 'Answer key'} page ${displayPageNum}`;
        img.className = 'w-full h-full object-cover';

        const numTag = document.createElement('span');
        numTag.className = 'absolute top-1 left-1 px-1.5 py-0.5 rounded bg-black/80 border border-white/15 font-mono tabular-nums text-[9.5px] font-bold text-[#f4f5f4]';
        numTag.textContent = `P${displayPageNum}`;

        imgWrap.appendChild(img);
        imgWrap.appendChild(numTag);

        const controls = document.createElement('div');
        controls.className = 'flex items-center justify-between gap-1';

        const rotBtn = document.createElement('button');
        rotBtn.type = 'button';
        rotBtn.className = 'px-1.5 h-6 rounded bg-white/[0.08] hover:bg-white/15 text-[10.5px] font-semibold text-[#2dd4bf] inline-flex items-center gap-0.5';
        rotBtn.title = 'Rotate 90\u00B0 clockwise';
        rotBtn.setAttribute('aria-label', `Rotate ${isQp ? 'question paper' : 'answer key'} page ${displayPageNum} 90 degrees clockwise`);
        rotBtn.textContent = '\u21BB 90\u00B0';
        rotBtn.addEventListener('click', () => {
          rotatePageEntryInPlace(pg);
          applyAdaptiveRecompressionIfNeeded();
          renderReferenceThumbnails(kind);
          renderScriptThumbnails();
        });

        const delBtn = document.createElement('button');
        delBtn.type = 'button';
        delBtn.className = 'px-1.5 h-6 rounded bg-rose-500/15 hover:bg-rose-500/25 text-[10px] font-semibold text-rose-300';
        delBtn.title = 'Remove page';
        delBtn.textContent = '\u00D7';
        delBtn.addEventListener('click', () => {
          pages.splice(idx, 1);
          renderReferenceThumbnails(kind);
          renderQuotaAndStarterPack();
        });

        controls.appendChild(rotBtn);
        controls.appendChild(delBtn);
        card.appendChild(imgWrap);
        card.appendChild(controls);
        grid.appendChild(card);
      });
    }

    updateReferenceStatusLine(kind);
    renderTruncationBanner(
      isQp ? 'evalQpTruncateWarn' : 'evalKeyTruncateWarn',
      isQp ? qpTruncationMsg : keyTruncationMsg
    );

    const hasText = isQp ? Boolean(uploadedQpText) : Boolean(uploadedKeyText);
    if (clearBtn) {
      clearBtn.classList.toggle('hidden', !hasText && pages.length === 0);
    }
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
    renderTruncationBanner('evalScriptTruncateWarn', scriptTruncationMsg);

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

      const rotBtn = document.createElement('button');
      rotBtn.type = 'button';
      rotBtn.className = 'w-6 h-6 rounded bg-white/[0.06] hover:bg-white/15 text-[11.5px] font-bold text-[#2dd4bf]';
      rotBtn.textContent = '\u21BB';
      rotBtn.title = 'Rotate 90\u00B0 clockwise';
      rotBtn.setAttribute('aria-label', `Rotate page ${idx + 1} 90 degrees`);
      rotBtn.addEventListener('click', () => {
        rotatePageEntryInPlace(pg);
        applyAdaptiveRecompressionIfNeeded();
        renderScriptThumbnails();
        renderQuotaAndStarterPack();
      });

      leftBtns.appendChild(prevBtn);
      leftBtns.appendChild(nextBtn);
      leftBtns.appendChild(rotBtn);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'px-1.5 h-6 rounded bg-rose-500/15 hover:bg-rose-500/25 text-[10px] font-semibold text-rose-300';
      delBtn.textContent = 'Remove';
      delBtn.addEventListener('click', () => {
        scriptPages.splice(idx, 1);
        if (scriptPages.length < MAX_SCRIPT_PAGES) {
          scriptTruncationMsg = '';
        }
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
      : Boolean(uploadedQpText || uploadedQpPages.length > 0);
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
    if (subjId && subjId !== 'auto') params.set('subject', subjId);
    if (Array.isArray(chaptersArr) && chaptersArr.length > 0) {
      params.set('chapters', chaptersArr.slice(0, 10).join('|'));
    }
    return `/papers?${params.toString()}`;
  }

  function getQuestionStatusBucket(q) {
    if (!q || q.attempted === false || q.status === 'unattempted') {
      return 'unattempted';
    }
    const max = Number(q.maxMarks) || 0;
    const awarded = Number(q.awardedMarks) || 0;
    if (q.status === 'correct' || (max > 0 && awarded >= max)) {
      return 'correct';
    }
    if (q.status === 'incorrect' || awarded <= 0) {
      return 'incorrect';
    }
    return 'partial';
  }

  function isOneMarkMcqQuestion(q) {
    if (!q) return false;
    if (q.isMcq === true && Number(q.maxMarks) <= 1) return true;
    return Number(q.maxMarks) === 1 && /^Q(?:uestion)?\s*1\s*\(/i.test(String(q.questionNumber || ''));
  }

  /**
   * Builds the collapsible "Scan Coverage — X / Y Pages Read" receipt card
   * right above Question-by-Question Examiner Review (100% XSS-safe DOM).
   */
  function buildScanCoverageReceiptCard(report) {
    const pageCoverage = Array.isArray(report.pageCoverage) ? report.pageCoverage : [];
    const coverageWarning = typeof report.coverageWarning === 'string' && report.coverageWarning.trim()
      ? report.coverageWarning.trim()
      : '';
    if (pageCoverage.length === 0 && !coverageWarning) return null;

    const totalPages = Math.max(pageCoverage.length, Math.floor(Number(report.uploadedPagesCount) || 0), 1);
    const clearPagesCount = pageCoverage.length > 0
      ? pageCoverage.filter(pg => pg && pg.readable !== false && Array.isArray(pg.questionsFound) && pg.questionsFound.length > 0).length
      : (coverageWarning ? 0 : totalPages);

    const hasFlaggedPage = pageCoverage.some(
      pg => !pg || pg.readable === false || !Array.isArray(pg.questionsFound) || pg.questionsFound.length === 0
    );
    const hasAttention = Boolean(coverageWarning) || hasFlaggedPage;

    const wrap = document.createElement('div');
    wrap.className = `eval-coverage-card ${hasAttention ? 'eval-coverage-card--warn' : ''} p-4 space-y-3`;

    const headerBtn = document.createElement('button');
    headerBtn.type = 'button';
    headerBtn.className = 'w-full flex flex-wrap items-center justify-between gap-2 text-left';

    const leftTitleWrap = document.createElement('div');
    leftTitleWrap.className = 'flex flex-wrap items-center gap-2';

    const titleSpan = document.createElement('span');
    titleSpan.className = 'font-mono tabular-nums text-xs sm:text-[13px] font-bold text-[#f4f5f4]';
    titleSpan.textContent = `Scan Coverage \u2014 ${clearPagesCount} / ${totalPages} Pages Read`;
    leftTitleWrap.appendChild(titleSpan);

    const badge = document.createElement('span');
    badge.className = hasAttention
      ? 'px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/40 font-mono text-[10px] font-bold text-amber-200'
      : 'px-2 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-400/35 font-mono text-[10px] font-bold text-emerald-300';
    badge.textContent = hasAttention ? 'Check Flagged Pages' : 'All Pages Verified';
    leftTitleWrap.appendChild(badge);

    const toggleTxt = document.createElement('span');
    toggleTxt.className = 'text-[11px] font-semibold text-[#2dd4bf]';

    headerBtn.appendChild(leftTitleWrap);
    headerBtn.appendChild(toggleTxt);
    wrap.appendChild(headerBtn);

    if (coverageWarning) {
      const warnBox = document.createElement('div');
      warnBox.className = 'rounded-xl bg-amber-500/15 border border-amber-400/35 px-3 py-2 text-xs text-amber-200 leading-relaxed';
      warnBox.textContent = coverageWarning;
      wrap.appendChild(warnBox);
    }

    const listBody = document.createElement('div');
    listBody.className = 'grid grid-cols-1 md:grid-cols-2 gap-2 pt-0.5';

    pageCoverage.forEach((pg, idx) => {
      const pNum = pg && Number.isInteger(Number(pg.pageNumber)) ? Number(pg.pageNumber) : (idx + 1);
      const qFound = pg && Array.isArray(pg.questionsFound) ? pg.questionsFound : [];
      const isReadable = pg ? pg.readable !== false : false;
      const isClean = isReadable && qFound.length > 0;

      const row = document.createElement('div');
      row.className = isClean
        ? 'rounded-xl bg-black/35 border border-white/10 px-3 py-2 space-y-0.5'
        : 'rounded-xl bg-amber-500/12 border border-amber-400/40 px-3 py-2 space-y-0.5';

      const line1 = document.createElement('div');
      line1.className = 'flex items-center justify-between gap-2 text-xs';

      const pLabel = document.createElement('span');
      pLabel.className = 'font-mono tabular-nums font-bold text-[#f4f5f4]';
      const statusWord = isClean
        ? 'Clear'
        : (!isReadable ? 'Unreadable / Check Rotation' : 'No Questions Matched');
      const qSummary = qFound.length > 0
        ? (qFound.length <= 8 ? qFound.join(', ') : `${qFound.slice(0, 7).join(', ')} +${qFound.length - 7} more`)
        : '0 questions extracted';
      pLabel.textContent = `P${pNum} \u00B7 ${statusWord}`;

      const countTag = document.createElement('span');
      countTag.className = isClean
        ? 'font-mono tabular-nums text-[10.5px] text-emerald-300 shrink-0'
        : 'font-mono tabular-nums text-[10.5px] text-amber-200 shrink-0';
      countTag.textContent = `${qFound.length} item${qFound.length === 1 ? '' : 's'}`;

      line1.appendChild(pLabel);
      line1.appendChild(countTag);

      const line2 = document.createElement('div');
      line2.className = 'text-[11px] font-mono text-[#a1a7a5] truncate';
      line2.textContent = qFound.length > 0
        ? qSummary
        : (pg && pg.note ? String(pg.note) : 'Rotate upright (\u21BB) or retake photo in brighter light.');

      row.appendChild(line1);
      row.appendChild(line2);
      listBody.appendChild(row);
    });

    let isOpen = hasAttention || pageCoverage.length <= 6;
    const syncExpandState = () => {
      listBody.classList.toggle('hidden', !isOpen || pageCoverage.length === 0);
      headerBtn.setAttribute('aria-expanded', String(isOpen));
      toggleTxt.textContent = pageCoverage.length === 0
        ? ''
        : (isOpen ? 'Hide page receipt' : 'Show page receipt');
    };
    headerBtn.addEventListener('click', () => {
      if (pageCoverage.length === 0) return;
      isOpen = !isOpen;
      syncExpandState();
    });
    syncExpandState();

    if (pageCoverage.length > 0) {
      wrap.appendChild(listBody);
    }

    return wrap;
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

    const isPartialScript = Boolean(report.isPartialScript);
    const displayMaxMarks = isPartialScript
      ? (Number(report.attemptedMaxMarks) || Number(report.maxMarks) || 0)
      : (Number(report.maxMarks) || 0);
    const displayPct = isPartialScript
      ? Math.min(100, Math.max(0, Number(report.attemptedPercentage ?? report.percentage) || 0))
      : Math.min(100, Math.max(0, Number(report.percentage) || 0));

    // 1. Top Score & Examiner Summary Hero
    const hero = document.createElement('div');
    hero.className = 'flex flex-col lg:flex-row lg:items-center justify-between gap-5 pb-5 border-b border-white/10';

    const scoreLeft = document.createElement('div');
    scoreLeft.className = 'flex items-center gap-4';

    // Crisp SVG Score Ring
    const radius = 34;
    const circum = 2 * Math.PI * radius;
    const dashOffset = circum - (displayPct / 100) * circum;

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
    fgCircle.setAttribute('stroke', displayPct >= 75 ? '#14b8a6' : (displayPct >= 50 ? '#38bdf8' : '#fbbf24'));
    fgCircle.setAttribute('stroke-width', '6');
    fgCircle.setAttribute('stroke-linecap', 'round');
    fgCircle.setAttribute('stroke-dasharray', String(circum.toFixed(2)));
    fgCircle.setAttribute('stroke-dashoffset', String(dashOffset.toFixed(2)));

    svg.appendChild(bgCircle);
    svg.appendChild(fgCircle);

    const ringLabel = document.createElement('span');
    ringLabel.className = 'absolute font-mono tabular-nums text-sm font-extrabold text-[#f4f5f4]';
    ringLabel.textContent = `${displayPct.toFixed(1)}%`;
    ringWrap.appendChild(svg);
    ringWrap.appendChild(ringLabel);

    const titleMeta = document.createElement('div');
    titleMeta.className = 'space-y-1.5 min-w-0';

    const pillRow = document.createElement('div');
    pillRow.className = 'flex flex-wrap items-center gap-1.5';

    const subjPill = document.createElement('span');
    subjPill.className = 'px-2.5 py-0.5 rounded-full bg-[#14b8a6]/15 border border-[#14b8a6]/35 text-[10px] font-mono font-bold uppercase text-[#2dd4bf]';
    subjPill.textContent = String(report.subject || 'ICSE');
    pillRow.appendChild(subjPill);

    if (report.selectedSubjectMismatch) {
      const autoSubjPill = document.createElement('span');
      autoSubjPill.className = 'px-2.5 py-0.5 rounded-full bg-sky-500/15 border border-sky-400/35 text-[10px] font-mono font-semibold text-sky-200';
      autoSubjPill.textContent = `Auto-corrected to ${report.subject || report.detectedSubject || 'ICSE'}`;
      if (report.originalSelectedSubject) {
        autoSubjPill.title = `Dropdown had "${report.originalSelectedSubject}" selected`;
      }
      pillRow.appendChild(autoSubjPill);
    }

    if (isPartialScript) {
      const partialPill = document.createElement('span');
      partialPill.className = 'px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/35 text-[10px] font-mono font-bold text-amber-200';
      partialPill.textContent = 'Partial Script Checked';
      pillRow.appendChild(partialPill);
    }

    const confMap = {
      high: { text: 'High Readability', cls: 'bg-emerald-500/15 text-emerald-300 border-emerald-400/30' },
      medium: { text: 'Medium Readability', cls: 'bg-amber-500/15 text-amber-300 border-amber-400/30' },
      low: { text: 'Low Readability (Check Orientation)', cls: 'bg-rose-500/15 text-rose-300 border-rose-400/30' }
    };
    const confInfo = confMap[report.readabilityConfidence] || confMap.medium;
    const confPill = document.createElement('span');
    confPill.className = `px-2.5 py-0.5 rounded-full border text-[10px] font-mono font-semibold ${confInfo.cls}`;
    confPill.textContent = confInfo.text;
    pillRow.appendChild(confPill);

    const srcPill = document.createElement('span');
    srcPill.className = 'px-2.5 py-0.5 rounded-full bg-white/[0.06] border border-white/10 text-[10px] font-mono text-[#a1a7a5]';
    srcPill.textContent = billingSource === 'paid' ? 'Starter Pack Credit' : 'AI Estimated CISCE Score';
    pillRow.appendChild(srcPill);

    const h3 = document.createElement('h3');
    h3.className = 'text-lg sm:text-xl font-bold text-[#f4f5f4] leading-snug';
    h3.textContent = String(report.paperTitle || 'Checked Answer Script');

    const marksLine = document.createElement('div');
    marksLine.className = 'font-mono tabular-nums text-sm font-bold text-[#2dd4bf]';
    marksLine.textContent = isPartialScript
      ? `Awarded: ${report.awardedMarks} / ${displayMaxMarks} Attempted (${displayPct.toFixed(1)}%)`
      : `Awarded: ${report.awardedMarks} / ${displayMaxMarks} Marks (${displayPct.toFixed(1)}%)`;

    titleMeta.appendChild(pillRow);
    titleMeta.appendChild(h3);
    titleMeta.appendChild(marksLine);

    if (isPartialScript && Number(report.paperMaxMarks) > displayMaxMarks) {
      const subMarks = document.createElement('div');
      subMarks.className = 'text-[11px] font-mono text-[#a1a7a5]';
      subMarks.textContent = `Paper total: ${report.paperMaxMarks} marks \u2014 unuploaded sections excluded`;
      titleMeta.appendChild(subMarks);
    }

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

    // 2. Section A vs Section B Comparison Bars (Null-Safe for Unattempted Sections)
    const secGrid = document.createElement('div');
    secGrid.className = 'grid grid-cols-1 md:grid-cols-2 gap-3.5';
    const sb = report.sectionBreakdown || {};

    [['Section A (Compulsory Core)', sb.sectionA, '#2dd4bf'], ['Section B (Structured Long Answers)', sb.sectionB, '#38bdf8']].forEach(([label, stat, color]) => {
      const sCard = document.createElement('div');
      sCard.className = 'rounded-2xl bg-white/[0.03] border border-white/10 p-4 space-y-2.5';

      const attemptedMax = stat ? Number(stat.attemptedMax ?? stat.max) : 0;
      const isAttemptedSection = Boolean(
        stat &&
        (stat.attemptedCount === undefined || stat.attemptedCount > 0) &&
        stat.percentage !== null &&
        stat.percentage !== undefined &&
        attemptedMax > 0
      );
      const sPct = isAttemptedSection ? Math.min(100, Math.max(0, Number(stat.percentage) || 0)) : 0;

      const topRow = document.createElement('div');
      topRow.className = 'flex items-center justify-between gap-2';
      const lbl = document.createElement('span');
      lbl.className = 'text-xs font-bold text-[#f4f5f4]';
      lbl.textContent = label;
      const scoreTxt = document.createElement('span');
      scoreTxt.className = isAttemptedSection
        ? 'font-mono tabular-nums text-xs font-bold text-[#f4f5f4]'
        : 'font-mono text-xs font-semibold text-[#6d7572]';
      scoreTxt.textContent = isAttemptedSection
        ? `${stat.awarded} / ${attemptedMax} Attempted (${sPct.toFixed(1)}%)`
        : 'Not Attempted';
      topRow.appendChild(lbl);
      topRow.appendChild(scoreTxt);

      const track = document.createElement('div');
      track.className = 'h-2 rounded-full bg-white/[0.07] overflow-hidden';
      const fill = document.createElement('div');
      fill.className = 'h-full rounded-full transition-all';
      fill.style.width = isAttemptedSection ? `${sPct}%` : '0%';
      fill.style.backgroundColor = isAttemptedSection ? color : 'transparent';
      track.appendChild(fill);

      const note = document.createElement('p');
      note.className = 'text-[11.5px] text-[#a1a7a5] leading-relaxed';
      note.textContent = isAttemptedSection && stat.notes
        ? String(stat.notes)
        : (stat && stat.notes ? String(stat.notes) : 'Not attempted on uploaded pages.');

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

    // 4. Collapsible "Scan Coverage — X / Y Pages Read" Receipt Card (Directly Above Question-by-Question Review)
    const coverageCard = buildScanCoverageReceiptCard(report);
    if (coverageCard) {
      mount.appendChild(coverageCard);
    }

    // 5. Question-by-Question Review with Mutually Exclusive Filter Chips (A + B + C + D === N)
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

    const bucketCounts = { correct: 0, partial: 0, incorrect: 0, unattempted: 0 };
    questions.forEach(q => {
      const b = getQuestionStatusBucket(q);
      bucketCounts[b] += 1;
    });

    const filterDefs = [
      ['all', `All (${questions.length})`],
      ['correct', `Full Marks (${bucketCounts.correct})`],
      ['partial', `Partial (${bucketCounts.partial})`],
      ['incorrect', `Incorrect (${bucketCounts.incorrect})`]
    ];
    if (bucketCounts.unattempted > 0) {
      filterDefs.push(['unattempted', `Unattempted (${bucketCounts.unattempted})`]);
    }

    if (!filterDefs.some(([key]) => key === activeQuestionFilter)) {
      activeQuestionFilter = 'all';
    }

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
        if (activeQuestionFilter === 'all') return true;
        return getQuestionStatusBucket(q) === activeQuestionFilter;
      });

      if (filtered.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'text-xs text-[#6d7572] py-4 text-center';
        empty.textContent = 'No questions match this filter.';
        qListEl.appendChild(empty);
        return;
      }

      filtered.forEach(q => {
        const bucket = getQuestionStatusBucket(q);
        const full = bucket === 'correct';
        const unattempted = bucket === 'unattempted';
        const zero = bucket === 'incorrect';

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

        if (!full && !unattempted && q.mistakeType && q.mistakeType !== 'none') {
          const mTag = document.createElement('span');
          mTag.className = 'px-2 py-0.5 rounded-md bg-amber-500/12 border border-amber-400/30 text-[10.5px] font-semibold text-amber-200';
          mTag.textContent = MISTAKE_LABELS[q.mistakeType] || q.mistakeType;
          leftInfo.appendChild(mTag);
        }

        const scoreBadge = document.createElement('span');
        if (unattempted) {
          scoreBadge.className = 'px-2.5 py-0.5 rounded-full bg-white/[0.05] border border-white/12 font-mono tabular-nums text-xs font-semibold text-[#a1a7a5]';
          scoreBadge.textContent = `Not Attempted (0 / ${q.maxMarks})`;
        } else if (full) {
          scoreBadge.className = 'px-2.5 py-0.5 rounded-full bg-emerald-500/15 border border-emerald-400/35 font-mono tabular-nums text-xs font-bold text-emerald-300';
          scoreBadge.textContent = `${q.awardedMarks} / ${q.maxMarks}`;
        } else if (zero) {
          scoreBadge.className = 'px-2.5 py-0.5 rounded-full bg-rose-500/15 border border-rose-400/35 font-mono tabular-nums text-xs font-bold text-rose-300';
          scoreBadge.textContent = `${q.awardedMarks} / ${q.maxMarks}`;
        } else {
          scoreBadge.className = 'px-2.5 py-0.5 rounded-full bg-amber-500/15 border border-amber-400/35 font-mono tabular-nums text-xs font-bold text-amber-200';
          scoreBadge.textContent = `${q.awardedMarks} / ${q.maxMarks}`;
        }

        headRow.appendChild(leftInfo);
        headRow.appendChild(scoreBadge);
        card.appendChild(headRow);

        const studentWrote = q.studentAnswerTranscription || q.studentAnswerSummary || '';
        const cleanOneLineRead = String(
          studentWrote || (unattempted ? 'Not attempted on uploaded pages' : 'Attempted on answer script')
        ).replace(/\s+/g, ' ').trim();

        // Compact 1-line "Read: <studentAnswerTranscription>" preview directly beneath header (always visible even when collapsed)
        const readPreview = document.createElement('div');
        readPreview.className = 'eval-read-preview text-[11.5px] font-mono text-[#9aa3a0]';
        readPreview.textContent = `Read: ${cleanOneLineRead}`;
        card.appendChild(readPreview);

        const fb = document.createElement('p');
        fb.className = 'text-xs text-[#e2e8f0] leading-relaxed';
        fb.textContent = String(q.feedback || '');
        card.appendChild(fb);

        const verifiedAns = q.verifiedCorrectAnswer || q.modelAnswerSnippet || '';
        const showKeywords =
          !isOneMarkMcqQuestion(q) &&
          Array.isArray(q.missingKeywords) &&
          q.missingKeywords.length > 0;

        const detailsToggle = document.createElement('button');
        detailsToggle.type = 'button';
        detailsToggle.className = 'text-[11px] font-semibold text-[#2dd4bf] hover:underline';

        const detailsBox = document.createElement('div');
        detailsBox.className = 'hidden pt-2 border-t border-white/10 space-y-2 text-xs';

        if (studentWrote) {
          const wrote = document.createElement('div');
          const wLbl = document.createElement('span');
          wLbl.className = 'font-semibold text-[#a1a7a5]';
          wLbl.textContent = 'What you wrote: ';
          const wVal = document.createElement('span');
          wVal.className = 'text-[#d5dad8]';
          wVal.textContent = String(studentWrote);
          wrote.appendChild(wLbl);
          wrote.appendChild(wVal);
          detailsBox.appendChild(wrote);
        }

        if (showKeywords) {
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

        if (verifiedAns) {
          const modRow = document.createElement('div');
          modRow.className = 'rounded-xl bg-[#14b8a6]/[0.08] border border-[#14b8a6]/25 p-2.5';
          const mLbl = document.createElement('span');
          mLbl.className = 'font-semibold text-[#2dd4bf]';
          mLbl.textContent = 'Verified CISCE answer: ';
          const mVal = document.createElement('span');
          mVal.className = 'text-[#e6eeeb]';
          mVal.textContent = String(verifiedAns);
          modRow.appendChild(mLbl);
          modRow.appendChild(mVal);
          detailsBox.appendChild(modRow);
        }

        let expanded = !full && !unattempted;
        detailsBox.classList.toggle('hidden', !expanded);
        detailsToggle.textContent = expanded ? 'Hide details' : 'Show full transcription & verified CISCE answer';
        detailsToggle.addEventListener('click', () => {
          expanded = !expanded;
          detailsBox.classList.toggle('hidden', !expanded);
          detailsToggle.textContent = expanded ? 'Hide details' : 'Show full transcription & verified CISCE answer';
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
   * Builds a lightweight responsive inline SVG chart plotting Overall %, Section A %, and Section B %.
   * Null-safe: breaks <polyline> segments cleanly whenever sectionAPct or sectionBPct is null (NEVER plots null as 0%).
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
      const contiguousSegments = [];
      let currentSegment = [];
      const validDots = [];

      trendSeries.forEach((pt, idx) => {
        const val = pt[sDef.key];
        if (val !== null && val !== undefined && typeof val === 'number' && Number.isFinite(val)) {
          const pointObj = { x: xAt(idx), y: yAt(val), val, title: pt.paperTitle, idx };
          currentSegment.push(pointObj);
          validDots.push(pointObj);
        } else if (currentSegment.length > 0) {
          contiguousSegments.push(currentSegment);
          currentSegment = [];
        }
      });

      if (currentSegment.length > 0) {
        contiguousSegments.push(currentSegment);
      }

      contiguousSegments.forEach(seg => {
        if (seg.length < 2) return;
        const poly = document.createElementNS(SVG_NS, 'polyline');
        poly.setAttribute('fill', 'none');
        poly.setAttribute('stroke', sDef.color);
        poly.setAttribute('stroke-width', sDef.width);
        if (sDef.dash) poly.setAttribute('stroke-dasharray', sDef.dash);
        poly.setAttribute('points', seg.map(p => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' '));
        svg.appendChild(poly);
      });

      validDots.forEach(p => {
        const dot = document.createElementNS(SVG_NS, 'circle');
        dot.setAttribute('cx', p.x.toFixed(1));
        dot.setAttribute('cy', p.y.toFixed(1));
        dot.setAttribute('r', sDef.key === 'overallPct' ? '4' : '3');
        dot.setAttribute('fill', sDef.color);
        const tip = document.createElementNS(SVG_NS, 'title');
        tip.textContent = `Test ${p.idx + 1} (${p.title}) \u2014 ${sDef.label}: ${p.val}%`;
        dot.appendChild(tip);
        svg.appendChild(dot);
      });
    });

    // X-axis test labels
    trendSeries.forEach((_pt, idx) => {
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

  function scrollReportCardIntoView() {
    const target = document.getElementById('evalReportCard') || document.getElementById('evalReportSection');
    if (target) {
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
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

      if (analyticsData.sectionTrend.length === 1) {
        const singleNote = document.createElement('div');
        singleNote.className = 'text-[11px] font-mono text-[#a1a7a5] text-center pt-0.5';
        singleNote.textContent = 'Check 1 more test to see your improvement trend line';
        chartCard.appendChild(singleNote);
      }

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

    // 4. Evaluated Tests History List (Clickable Cards + Partial Badge + Delete with stopPropagation)
    const histSection = document.createElement('div');
    histSection.className = 'space-y-2.5 pt-2';
    const histTitle = document.createElement('div');
    histTitle.className = 'text-xs font-mono uppercase tracking-wider text-[#a1a7a5]';
    histTitle.textContent = 'Checked Script History';
    histSection.appendChild(histTitle);

    const histGrid = document.createElement('div');
    histGrid.className = 'grid grid-cols-1 md:grid-cols-2 gap-2.5';

    evaluationsList.forEach(ev => {
      const isPartial = Boolean(ev.isPartialScript || (ev.evaluation && ev.evaluation.isPartialScript));
      const paperTotal = Number(ev.paperMaxMarks || (ev.evaluation && ev.evaluation.paperMaxMarks) || ev.maxMarks);

      const row = document.createElement('div');
      row.className = 'rounded-xl bg-white/[0.03] hover:bg-white/[0.06] border border-white/10 hover:border-white/20 p-3 flex items-center justify-between gap-3 cursor-pointer transition';

      const openReport = () => {
        if (!ev.evaluation) return;
        activeQuestionFilter = 'all';
        renderEvaluationReport(ev.evaluation, 'saved');
        scrollReportCardIntoView();
      };
      row.addEventListener('click', openReport);

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'text-left flex-1 min-w-0 space-y-1';

      const titleWrap = document.createElement('div');
      titleWrap.className = 'flex items-center gap-1.5 min-w-0';

      const tLine = document.createElement('span');
      tLine.className = 'text-xs font-bold text-[#f4f5f4] truncate';
      tLine.textContent = ev.paperTitle;
      titleWrap.appendChild(tLine);

      if (isPartial) {
        const pBadge = document.createElement('span');
        pBadge.className = 'px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-400/35 font-mono text-[9.5px] font-bold text-amber-200 shrink-0';
        pBadge.textContent = 'Partial';
        titleWrap.appendChild(pBadge);
      }

      const subLine = document.createElement('div');
      subLine.className = 'text-[11px] font-mono tabular-nums text-[#a1a7a5]';
      const shortDate = ev.createdAt ? new Date(ev.createdAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' }) : '';
      const scorePart = isPartial && paperTotal > ev.maxMarks
        ? `${ev.awardedMarks}/${ev.maxMarks} (${ev.percentage}%) \u00B7 Partial of ${paperTotal}m`
        : `${ev.awardedMarks}/${ev.maxMarks} (${ev.percentage}%)`;
      subLine.textContent = `${ev.subject} \u00B7 ${scorePart}${shortDate ? ` \u00B7 ${shortDate}` : ''}`;

      openBtn.appendChild(titleWrap);
      openBtn.appendChild(subLine);

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      const isConfirming = pendingDeleteEvalId === ev.id;
      delBtn.className = isConfirming
        ? 'px-2.5 h-7 rounded-lg bg-rose-600 text-white text-[10.5px] font-bold shrink-0'
        : 'px-2.5 h-7 rounded-lg bg-white/[0.05] hover:bg-rose-500/20 text-[#a1a7a5] hover:text-rose-300 text-[10.5px] font-semibold shrink-0';
      delBtn.textContent = isConfirming ? 'Confirm?' : 'Delete';
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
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
          if (!userManuallyPickedUploadSubject) {
            evalSubjectId = 'auto';
          }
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
    renderSubjectSelects();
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
      showEvalError('Please add at least 1 handwritten answer script photo or PDF.', { scrollIntoView: true });
      return;
    }

    if (qpMode === 'podha' && !selectedPodhaPaperId) {
      showEvalError('Select a PoDha paper or switch Step 1 to "Upload PDF / Photos".', { scrollIntoView: true });
      return;
    }
    if (qpMode === 'upload' && !uploadedQpText && uploadedQpPages.length === 0) {
      showEvalError('Please upload the Question Paper PDF or photos in Step 1.', { scrollIntoView: true });
      return;
    }

    const token = await getVerifiedAccessToken();
    if (!token) {
      showEvalError('Your sign-in session expired. Please sign in again.', { scrollIntoView: true });
      return;
    }

    applyAdaptiveRecompressionIfNeeded();

    const subj = getSubjectRecord(evalSubjectId);
    const submittedSubject = (qpMode === 'upload' && (!subj || evalSubjectId === 'auto'))
      ? 'auto'
      : (subj ? getSubjectDisplayName(subj) : 'auto');
    const titleInput = document.getElementById('evalPaperTitleInput');
    const customTitle = titleInput ? titleInput.value.trim() : '';

    evalSubmitting = true;
    showEvalError('');
    renderQuotaAndStarterPack();

    try {
      const payload = {
        subject: submittedSubject,
        paperTitle: customTitle || undefined,
        questionPaperFileName: qpMode === 'upload' && uploadedQpFileName ? uploadedQpFileName : undefined,
        sourcePaperId: qpMode === 'podha' ? selectedPodhaPaperId : undefined,
        questionPaperText: qpMode === 'upload' && uploadedQpText ? uploadedQpText : undefined,
        questionPaperImages: qpMode === 'upload' && uploadedQpPages.length > 0
          ? uploadedQpPages.map((pg, idx) => ({
              mimeType: pg.mimeType,
              data: pg.data,
              pageNumber: pg.sourcePageNumber || (idx + 1)
            }))
          : undefined,
        answerKeyText: qpMode === 'upload' && uploadedKeyText ? uploadedKeyText : undefined,
        answerKeyImages: qpMode === 'upload' && uploadedKeyPages.length > 0
          ? uploadedKeyPages.map((pg, idx) => ({
              mimeType: pg.mimeType,
              data: pg.data,
              pageNumber: pg.sourcePageNumber || (idx + 1)
            }))
          : undefined,
        answerScriptImages: scriptPages.map((pg, idx) => ({
          mimeType: pg.mimeType,
          data: pg.data,
          pageNumber: idx + 1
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
        const wasRefunded = Boolean(data && (data.refunded || data.creditRefunded));
        showEvalError(
          (data && data.error) || 'Could not evaluate answer script right now.',
          {
            errorCode: (data && (data.errorCode || data.code)) || '',
            detail: (data && data.detail) || '',
            refunded: wasRefunded,
            billingSource: (data && data.billingSource) || 'free',
            scrollIntoView: true
          }
        );
        return;
      }

      if (!data || !data.evaluation) {
        showEvalError('Received an empty evaluation response. Please try again.', { scrollIntoView: true });
        return;
      }

      startCooldownTicker(30);
      activeQuestionFilter = 'all';
      renderEvaluationReport(data.evaluation, data.billingSource || 'free');

      const ev = data.evaluation;
      const toastMax = ev.isPartialScript ? (ev.attemptedMaxMarks || ev.maxMarks) : ev.maxMarks;
      c.showToast(
        `Script evaluated: ${ev.awardedMarks}/${toastMax} (${ev.percentage}%)${ev.isPartialScript ? ' \u00B7 Partial' : ''}`,
        'emerald'
      );

      scrollReportCardIntoView();
      await hydrateEvaluatorWorkspace(true);
    } catch (_) {
      showEvalError(
        'Network error while uploading answer script. Please check your connection and try again.',
        { scrollIntoView: true }
      );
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
        body: JSON.stringify({ packId: 'starter_47', returnPath: '/evaluate' })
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
        evalSubjectId = subjSel.value || 'auto';
        if (qpMode === 'upload') {
          userManuallyPickedUploadSubject = evalSubjectId !== 'auto';
        }
        renderSubjectHintNote();
        syncTopSwitcherLinks();
      });
    }

    const modePodhaBtn = document.getElementById('evalModePodhaBtn');
    const modeUploadBtn = document.getElementById('evalModeUploadBtn');
    if (modePodhaBtn) {
      modePodhaBtn.addEventListener('click', () => {
        qpMode = 'podha';
        const chosen = podhaRecentPapers.find(p => p.id === selectedPodhaPaperId);
        if (chosen) {
          const matchedId = findSubjectIdByName(chosen.subject);
          if (matchedId && matchedId !== 'auto') evalSubjectId = matchedId;
        }
        renderQpModeTabs();
        renderSubjectSelects();
        renderQuotaAndStarterPack();
      });
    }
    if (modeUploadBtn) {
      modeUploadBtn.addEventListener('click', () => {
        qpMode = 'upload';
        if (!userManuallyPickedUploadSubject) {
          evalSubjectId = 'auto';
        }
        renderQpModeTabs();
        renderSubjectSelects();
        renderQuotaAndStarterPack();
      });
    }

    const podhaSel = document.getElementById('evalPodhaPaperSelect');
    if (podhaSel) {
      podhaSel.addEventListener('change', () => {
        selectedPodhaPaperId = podhaSel.value;
        const chosen = podhaRecentPapers.find(p => p.id === selectedPodhaPaperId);
        if (chosen) {
          const matchedId = findSubjectIdByName(chosen.subject);
          if (matchedId && matchedId !== 'auto') {
            evalSubjectId = matchedId;
            renderSubjectSelects();
          }
        }
        renderPodhaPapersDropdown();
        renderQuotaAndStarterPack();
      });
    }

    // Mode B Question Paper upload (up to 10 pages + hybrid digital text & diagram extraction)
    const qpInput = document.getElementById('evalQpFileInput');
    const qpStatus = document.getElementById('evalQpStatusText');
    const clearQpBtn = document.getElementById('evalClearQpBtn');
    if (qpInput) {
      qpInput.addEventListener('change', async () => {
        if (!qpInput.files || qpInput.files.length === 0) return;
        if (qpStatus) qpStatus.textContent = 'Processing question paper & diagrams on device...';
        showEvalError('');
        try {
          const res = await processReferenceFiles(qpInput.files, MAX_QP_PAGES);
          uploadedQpFileName = res.fileName || '';
          uploadedQpText = res.text || '';
          uploadedQpTextPageCount = Number(res.pageCount) || 0;
          uploadedQpPages = res.pages || [];
          qpTruncationMsg = res.truncationWarning || '';

          qpDetectedSubjectHint = detectSubjectHintFromFilename(uploadedQpFileName);
          if (!userManuallyPickedUploadSubject) {
            evalSubjectId = 'auto';
          }

          applyAdaptiveRecompressionIfNeeded();
          renderSubjectSelects();
          renderReferenceThumbnails('qp');
          renderScriptThumbnails();
        } catch (err) {
          uploadedQpFileName = '';
          uploadedQpText = '';
          uploadedQpTextPageCount = 0;
          uploadedQpPages = [];
          qpTruncationMsg = '';
          qpDetectedSubjectHint = '';
          renderSubjectHintNote();
          renderReferenceThumbnails('qp');
          if (qpStatus) qpStatus.textContent = 'Upload failed.';
          showEvalError((err && err.message) || 'Failed to read question paper file.', { scrollIntoView: true });
        } finally {
          qpInput.value = '';
        }
        renderQuotaAndStarterPack();
      });
    }
    if (clearQpBtn) {
      clearQpBtn.addEventListener('click', () => {
        uploadedQpFileName = '';
        uploadedQpText = '';
        uploadedQpTextPageCount = 0;
        uploadedQpPages = [];
        qpTruncationMsg = '';
        qpDetectedSubjectHint = '';
        if (qpInput) qpInput.value = '';
        renderSubjectHintNote();
        renderReferenceThumbnails('qp');
        renderQuotaAndStarterPack();
      });
    }

    // Mode B Optional Answer Key upload (up to 8 pages + hybrid digital text & diagram extraction)
    const keyInput = document.getElementById('evalKeyFileInput');
    const keyStatus = document.getElementById('evalKeyStatusText');
    const clearKeyBtn = document.getElementById('evalClearKeyBtn');
    if (keyInput) {
      keyInput.addEventListener('change', async () => {
        if (!keyInput.files || keyInput.files.length === 0) return;
        if (keyStatus) keyStatus.textContent = 'Processing answer key & diagrams on device...';
        showEvalError('');
        try {
          const res = await processReferenceFiles(keyInput.files, MAX_KEY_PAGES);
          uploadedKeyText = res.text || '';
          uploadedKeyTextPageCount = Number(res.pageCount) || 0;
          uploadedKeyPages = res.pages || [];
          keyTruncationMsg = res.truncationWarning || '';

          applyAdaptiveRecompressionIfNeeded();
          renderReferenceThumbnails('key');
          renderScriptThumbnails();
        } catch (err) {
          uploadedKeyText = '';
          uploadedKeyTextPageCount = 0;
          uploadedKeyPages = [];
          keyTruncationMsg = '';
          renderReferenceThumbnails('key');
          showEvalError((err && err.message) || 'Failed to read answer key file.', { scrollIntoView: true });
        } finally {
          keyInput.value = '';
        }
      });
    }
    if (clearKeyBtn) {
      clearKeyBtn.addEventListener('click', () => {
        uploadedKeyText = '';
        uploadedKeyTextPageCount = 0;
        uploadedKeyPages = [];
        keyTruncationMsg = '';
        if (keyInput) keyInput.value = '';
        renderReferenceThumbnails('key');
      });
    }

    // Step 2 Handwritten Answer Script upload (1 to 16 pages)
    const scriptInput = document.getElementById('evalScriptFileInput');
    if (scriptInput) {
      scriptInput.addEventListener('change', async () => {
        if (!scriptInput.files || scriptInput.files.length === 0) return;
        try {
          await appendScriptFiles(scriptInput.files);
        } catch (err) {
          showEvalError((err && err.message) || 'Could not process answer script pages.', { scrollIntoView: true });
        } finally {
          scriptInput.value = '';
        }
      });
    }

    const clearScriptBtn = document.getElementById('evalClearScriptBtn');
    if (clearScriptBtn) {
      clearScriptBtn.addEventListener('click', () => {
        scriptPages = [];
        scriptTruncationMsg = '';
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
      userManuallyPickedUploadSubject = evalSubjectId !== 'auto';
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
    renderReferenceThumbnails('qp');
    renderReferenceThumbnails('key');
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
