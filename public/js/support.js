/**
 * PoDha ICSE — Voluntary "Support PoDha" UPI Modal & 100% Offline SVG QR Generator (js/support.js)
 * - Zero popups, zero ad-walls, never mounted inside the PDF reader
 * - 100% client-side ISO/IEC 18004 QR Code Byte-Mode Encoder (Versions 1–10, Level M)
 *   with zero external QR API calls (strictly preserves Content-Security-Policy)
 * - Crisp white 4-module quiet zone for instant dark-mode phone camera scanning
 */
(function (global) {
  'use strict';

  // ==========================================================================
  // OWNER CONFIGURATION: Paste your real UPI ID & Payee Name on lines 15–16
  // ==========================================================================
  const PODHA_SUPPORT_CONFIG = {
    upiId: '8050750404@fam',
    payeeName: 'PoDha ICSE',
    note: 'Support PoDha ICSE'
  };

  const PRESET_AMOUNTS = [20, 50, 100, 'custom'];

  function isPlaceholderUpi(upiId) {
    const clean = String(upiId || '').trim();
    if (!clean) return true;
    if (/REPLACE_WITH/i.test(clean)) return true;
    return !/^[A-Za-z0-9._-]{2,}@[A-Za-z0-9.-]{2,}$/.test(clean);
  }

  function sanitizeAmountString(raw) {
    if (raw === null || raw === undefined || raw === '') return '';
    const num = Number(String(raw).trim());
    if (!Number.isFinite(num) || num <= 0 || num > 100000) return '';
    return Number.isInteger(num) ? String(num) : num.toFixed(2).replace(/\.00$/, '');
  }

  /**
   * Builds a standard NPCI UPI deep-link URI. Omits `am` when amount is empty.
   */
  function buildUpiUri(cfg = PODHA_SUPPORT_CONFIG, rawAmount = '') {
    const pa = String((cfg && cfg.upiId) || '').trim();
    const pn = String((cfg && cfg.payeeName) || 'PoDha ICSE').trim();
    const tn = String((cfg && cfg.note) || 'Support PoDha ICSE').trim();
    const am = sanitizeAmountString(rawAmount);

    const params = [
      `pa=${encodeURIComponent(pa)}`,
      `pn=${encodeURIComponent(pn)}`
    ];
    if (am) {
      params.push(`am=${encodeURIComponent(am)}`);
    }
    params.push('cu=INR');
    if (tn) {
      params.push(`tn=${encodeURIComponent(tn)}`);
    }
    return `upi://pay?${params.join('&')}`;
  }

  // ==========================================================================
  // 100% OFFLINE ISO/IEC 18004 QR CODE GENERATOR (Versions 1–10, EC Level M)
  // ==========================================================================

  // Total codewords, EC codewords per block, and [numBlocksG1, dataCwG1, numBlocksG2, dataCwG2] for Level M (V1..V10)
  const QR_VERSION_M_SPECS = [
    null,
    { totalData: 16,  ecPerBlock: 10, g1: [1, 16], g2: [0, 0],  align: [] },
    { totalData: 28,  ecPerBlock: 16, g1: [1, 28], g2: [0, 0],  align: [6, 18] },
    { totalData: 44,  ecPerBlock: 26, g1: [1, 44], g2: [0, 0],  align: [6, 22] },
    { totalData: 64,  ecPerBlock: 18, g1: [2, 32], g2: [0, 0],  align: [6, 26] },
    { totalData: 86,  ecPerBlock: 24, g1: [2, 43], g2: [0, 0],  align: [6, 30] },
    { totalData: 108, ecPerBlock: 16, g1: [4, 27], g2: [0, 0],  align: [6, 34] },
    { totalData: 124, ecPerBlock: 18, g1: [4, 31], g2: [0, 0],  align: [6, 22, 38] },
    { totalData: 154, ecPerBlock: 22, g1: [2, 38], g2: [2, 39], align: [6, 24, 42] },
    { totalData: 182, ecPerBlock: 22, g1: [3, 36], g2: [2, 37], align: [6, 26, 46] },
    { totalData: 216, ecPerBlock: 26, g1: [4, 43], g2: [1, 44], align: [6, 28, 50] }
  ];

  const GF_EXP = new Uint8Array(512);
  const GF_LOG = new Uint8Array(256);
  (function initGaloisField() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      GF_EXP[i] = x;
      GF_LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) {
      GF_EXP[i] = GF_EXP[i - 255];
    }
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return GF_EXP[GF_LOG[a] + GF_LOG[b]];
  }

  function rsGeneratorPoly(degree) {
    let poly = new Uint8Array([1]);
    for (let i = 0; i < degree; i++) {
      const next = new Uint8Array(poly.length + 1);
      const root = GF_EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], root);
      }
      poly = next;
    }
    return poly;
  }

  function rsComputeRemainder(dataBytes, ecLen) {
    const gen = rsGeneratorPoly(ecLen);
    const rem = new Uint8Array(ecLen);
    for (let i = 0; i < dataBytes.length; i++) {
      const factor = dataBytes[i] ^ rem[0];
      for (let j = 0; j < ecLen - 1; j++) {
        rem[j] = rem[j + 1] ^ gfMul(gen[j + 1], factor);
      }
      rem[ecLen - 1] = gfMul(gen[ecLen], factor);
    }
    return rem;
  }

  function utf8Bytes(text) {
    if (typeof TextEncoder !== 'undefined') {
      return new TextEncoder().encode(String(text));
    }
    const s = unescape(encodeURIComponent(String(text)));
    const arr = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) arr[i] = s.charCodeAt(i);
    return arr;
  }

  function pickQrVersion(byteLen) {
    for (let v = 1; v <= 10; v++) {
      const countBits = v <= 9 ? 8 : 16;
      const neededBits = 4 + countBits + byteLen * 8;
      const capBits = QR_VERSION_M_SPECS[v].totalData * 8;
      if (neededBits <= capBits) return v;
    }
    throw new Error('QR payload exceeds offline Version 10 capacity');
  }

  function encodeDataCodewords(payloadBytes, version) {
    const spec = QR_VERSION_M_SPECS[version];
    const totalBitsCap = spec.totalData * 8;
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) {
        bits.push((val >>> i) & 1);
      }
    };

    // Byte mode indicator (0100) + character count (8 bits for V1..9, 16 bits for V10)
    pushBits(0b0100, 4);
    pushBits(payloadBytes.length, version <= 9 ? 8 : 16);
    for (let i = 0; i < payloadBytes.length; i++) {
      pushBits(payloadBytes[i], 8);
    }

    // Terminator (up to 4 zero bits) & byte boundary alignment
    const termLen = Math.min(4, totalBitsCap - bits.length);
    pushBits(0, termLen);
    while (bits.length % 8 !== 0) bits.push(0);

    const codewords = new Uint8Array(spec.totalData);
    let byteIdx = 0;
    for (let b = 0; b < bits.length; b += 8) {
      let val = 0;
      for (let k = 0; k < 8; k++) val = (val << 1) | bits[b + k];
      codewords[byteIdx++] = val;
    }

    const pads = [0xec, 0x11];
    let p = 0;
    while (byteIdx < spec.totalData) {
      codewords[byteIdx++] = pads[p & 1];
      p++;
    }
    return codewords;
  }

  function buildInterleavedCodewords(dataCw, version) {
    const spec = QR_VERSION_M_SPECS[version];
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;

    const addGroup = (numBlocks, len) => {
      for (let i = 0; i < numBlocks; i++) {
        const slice = dataCw.subarray(offset, offset + len);
        offset += len;
        dataBlocks.push(slice);
        ecBlocks.push(rsComputeRemainder(slice, spec.ecPerBlock));
      }
    };
    addGroup(spec.g1[0], spec.g1[1]);
    addGroup(spec.g2[0], spec.g2[1]);

    const out = [];
    const maxDataLen = Math.max(spec.g1[1], spec.g2[1]);
    for (let col = 0; col < maxDataLen; col++) {
      for (let b = 0; b < dataBlocks.length; b++) {
        if (col < dataBlocks[b].length) out.push(dataBlocks[b][col]);
      }
    }
    for (let col = 0; col < spec.ecPerBlock; col++) {
      for (let b = 0; b < ecBlocks.length; b++) {
        out.push(ecBlocks[b][col]);
      }
    }
    return out;
  }

  function computeFormatBits(ecLevelBits, maskPattern) {
    const data = (ecLevelBits << 3) | maskPattern;
    let rem = data << 10;
    for (let i = 14; i >= 10; i--) {
      if ((rem >>> i) & 1) rem ^= (0x537 << (i - 10));
    }
    return ((data << 10) | rem) ^ 0x5412;
  }

  function computeVersionBits(version) {
    let rem = version << 12;
    for (let i = 17; i >= 12; i--) {
      if ((rem >>> i) & 1) rem ^= (0x1f25 << (i - 12));
    }
    return (version << 12) | rem;
  }

  function maskBit(mask, r, c) {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  }

  function scoreQrMatrix(mat, size) {
    let penalty = 0;
    // Rule 1: Runs of >= 5 identical modules in rows & cols
    for (let r = 0; r < size; r++) {
      let runLen = 1;
      for (let c = 1; c < size; c++) {
        if (mat[r][c] === mat[r][c - 1]) {
          runLen++;
          if (runLen === 5) penalty += 3;
          else if (runLen > 5) penalty += 1;
        } else {
          runLen = 1;
        }
      }
    }
    for (let c = 0; c < size; c++) {
      let runLen = 1;
      for (let r = 1; r < size; r++) {
        if (mat[r][c] === mat[r - 1][c]) {
          runLen++;
          if (runLen === 5) penalty += 3;
          else if (runLen > 5) penalty += 1;
        } else {
          runLen = 1;
        }
      }
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = mat[r][c];
        if (v === mat[r][c + 1] && v === mat[r + 1][c] && v === mat[r + 1][c + 1]) {
          penalty += 3;
        }
      }
    }
    return penalty;
  }

  /**
   * Encodes arbitrary UTF-8 string into a boolean 2D QR matrix (true = dark module).
   */
  function generateQrMatrix(text) {
    const payload = utf8Bytes(text);
    const version = pickQrVersion(payload.length);
    const size = 17 + version * 4;
    const spec = QR_VERSION_M_SPECS[version];

    const modules = Array.from({ length: size }, () => new Uint8Array(size));
    const isFunction = Array.from({ length: size }, () => new Uint8Array(size));

    const setFunc = (r, c, dark) => {
      if (r < 0 || r >= size || c < 0 || c >= size) return;
      modules[r][c] = dark ? 1 : 0;
      isFunction[r][c] = 1;
    };

    // Finder patterns + 1-module white separators
    const placeFinder = (topR, leftC) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = topR + dr;
          const c = leftC + dc;
          if (r < 0 || r >= size || c < 0 || c >= size) continue;
          const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
          const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
          const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
          setFunc(r, c, inOuter && (onBorder || inCenter));
        }
      }
    };
    placeFinder(0, 0);
    placeFinder(0, size - 7);
    placeFinder(size - 7, 0);

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      setFunc(6, i, i % 2 === 0);
      setFunc(i, 6, i % 2 === 0);
    }

    // Alignment patterns
    const coords = spec.align;
    for (let i = 0; i < coords.length; i++) {
      for (let j = 0; j < coords.length; j++) {
        if ((i === 0 && j === 0) || (i === 0 && j === coords.length - 1) || (i === coords.length - 1 && j === 0)) {
          continue;
        }
        const cr = coords[i];
        const cc = coords[j];
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
            setFunc(cr + dr, cc + dc, dark);
          }
        }
      }
    }

    // Dark module & reserved format areas
    setFunc(4 * version + 9, 8, true);
    for (let i = 0; i <= 8; i++) {
      if (!isFunction[8][i]) setFunc(8, i, false);
      if (!isFunction[i][8]) setFunc(i, 8, false);
    }
    for (let i = 0; i < 8; i++) {
      if (!isFunction[8][size - 1 - i]) setFunc(8, size - 1 - i, false);
      if (!isFunction[size - 1 - i][8]) setFunc(size - 1 - i, 8, false);
    }

    // Version info for V7..V10
    if (version >= 7) {
      const vBits = computeVersionBits(version);
      for (let i = 0; i < 18; i++) {
        const bit = ((vBits >>> i) & 1) === 1;
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        setFunc(b, a, bit);
        setFunc(a, b, bit);
      }
    }

    // Zigzag data + EC bit placement
    const dataCw = encodeDataCodewords(payload, version);
    const allCw = buildInterleavedCodewords(dataCw, version);
    let bitIdx = 0;
    const totalBits = allCw.length * 8;

    for (let right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (let vert = 0; vert < size; vert++) {
        const upward = ((right + 1) & 2) === 0;
        const r = upward ? (size - 1 - vert) : vert;
        for (let j = 0; j < 2; j++) {
          const c = right - j;
          if (isFunction[r][c]) continue;
          let dark = false;
          if (bitIdx < totalBits) {
            dark = ((allCw[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1;
            bitIdx++;
          }
          modules[r][c] = dark ? 1 : 0;
        }
      }
    }

    const writeFormatInfo = (mat, mask) => {
      // EC Level M = 00 in QR Format Info encoding
      const bits = computeFormatBits(0b00, mask);
      for (let i = 0; i <= 5; i++) mat[8][i] = (bits >>> i) & 1;
      mat[8][7] = (bits >>> 6) & 1;
      mat[8][8] = (bits >>> 7) & 1;
      mat[7][8] = (bits >>> 8) & 1;
      for (let i = 9; i < 15; i++) mat[14 - i][8] = (bits >>> i) & 1;

      for (let i = 0; i < 8; i++) mat[8][size - 1 - i] = (bits >>> i) & 1;
      for (let i = 8; i < 15; i++) mat[size - 15 + i][8] = (bits >>> i) & 1;
      mat[size - 8][8] = 1;
    };

    // Choose lowest-penalty mask (0..7)
    let bestMask = 0;
    let bestScore = Infinity;
    let bestMat = null;

    for (let mask = 0; mask < 8; mask++) {
      const candidate = modules.map(row => new Uint8Array(row));
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          if (!isFunction[r][c] && maskBit(mask, r, c)) {
            candidate[r][c] ^= 1;
          }
        }
      }
      writeFormatInfo(candidate, mask);
      const score = scoreQrMatrix(candidate, size);
      if (score < bestScore) {
        bestScore = score;
        bestMask = mask;
        bestMat = candidate;
      }
    }

    return {
      version,
      size,
      mask: bestMask,
      matrix: bestMat.map(row => Array.from(row, v => v === 1))
    };
  }

  /**
   * Builds a crisp offline SVG element with a 4-module white quiet zone.
   */
  function createQrSvgElement(text, pixelSize = 188) {
    const qr = generateQrMatrix(text);
    const quiet = 4;
    const viewSize = qr.size + quiet * 2;
    const SVG_NS = 'http://www.w3.org/2000/svg';

    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', `0 0 ${viewSize} ${viewSize}`);
    svg.setAttribute('width', String(pixelSize));
    svg.setAttribute('height', String(pixelSize));
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', 'UPI Payment QR Code');
    svg.setAttribute('shape-rendering', 'crispEdges');

    const bg = document.createElementNS(SVG_NS, 'rect');
    bg.setAttribute('width', String(viewSize));
    bg.setAttribute('height', String(viewSize));
    bg.setAttribute('fill', '#ffffff');
    svg.appendChild(bg);

    const segs = [];
    for (let r = 0; r < qr.size; r++) {
      for (let c = 0; c < qr.size; c++) {
        if (qr.matrix[r][c]) {
          segs.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
        }
      }
    }

    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', segs.join(''));
    path.setAttribute('fill', '#050607');
    svg.appendChild(path);

    return svg;
  }

  // ==========================================================================
  // VOLUNTARY SUPPORT MODAL UI
  // ==========================================================================
  let modalEl = null;
  let qrSlotEl = null;
  let customWrapEl = null;
  let customInputEl = null;
  let openUpiLinkEl = null;
  let copyBtnEl = null;
  let amountHintEl = null;
  let selectedPreset = 50;
  let initialized = false;

  function getActiveAmountString() {
    if (selectedPreset === 'custom') {
      return sanitizeAmountString(customInputEl ? customInputEl.value : '');
    }
    return sanitizeAmountString(selectedPreset);
  }

  function refreshModalPaymentState() {
    if (!modalEl || isPlaceholderUpi(PODHA_SUPPORT_CONFIG.upiId)) return;

    const amt = getActiveAmountString();
    const uri = buildUpiUri(PODHA_SUPPORT_CONFIG, amt);

    if (qrSlotEl) {
      qrSlotEl.innerHTML = '';
      qrSlotEl.appendChild(createQrSvgElement(uri, 184));
    }
    if (openUpiLinkEl) {
      openUpiLinkEl.href = uri;
      openUpiLinkEl.textContent = amt ? `Open UPI App (₹${amt})` : 'Open UPI App';
    }
    if (amountHintEl) {
      amountHintEl.textContent = amt
        ? `Scan with any UPI app · Pre-filled ₹${amt}`
        : 'Scan with any UPI app · Enter any amount in your app';
    }

    modalEl.querySelectorAll('[data-support-preset]').forEach(btn => {
      const val = btn.getAttribute('data-support-preset');
      const active = String(selectedPreset) === val;
      btn.className = active
        ? 'px-3 min-h-[36px] rounded-xl btn-ink-primary text-xs font-mono tabular-nums font-semibold lg-spring'
        : 'px-3 min-h-[36px] rounded-xl btn-ink-secondary text-xs font-mono tabular-nums font-semibold lg-spring';
    });

    if (customWrapEl) {
      customWrapEl.classList.toggle('hidden', selectedPreset !== 'custom');
    }
  }

  function ensureSupportModal() {
    if (modalEl || typeof document === 'undefined') return;

    const backdrop = document.createElement('div');
    backdrop.id = 'podhaSupportModal';
    backdrop.className = 'hidden fixed inset-0 z-[106] lg-modal-backdrop flex items-center justify-center p-3 sm:p-4';
    backdrop.setAttribute('role', 'dialog');
    backdrop.setAttribute('aria-modal', 'true');
    backdrop.setAttribute('aria-labelledby', 'podhaSupportModalTitle');

    const shell = document.createElement('div');
    shell.className = 'w-full max-w-md lg-modal-shell p-5 sm:p-6 space-y-4 max-h-[90dvh] overflow-y-auto custom-scrollbar';

    // Header
    const header = document.createElement('div');
    header.className = 'flex items-start justify-between gap-3';

    const titleWrap = document.createElement('div');
    const eyebrow = document.createElement('div');
    eyebrow.className = 'text-[10.5px] font-mono uppercase tracking-[0.16em] text-[#6d7572]';
    eyebrow.textContent = '100% Voluntary · Student Archive';

    const title = document.createElement('h2');
    title.id = 'podhaSupportModalTitle';
    title.className = 'text-base sm:text-lg font-bold text-[#f4f5f4] mt-0.5 tracking-tight';
    title.textContent = 'Support PoDha ICSE';

    titleWrap.appendChild(eyebrow);
    titleWrap.appendChild(title);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'w-9 h-9 rounded-xl btn-ink-secondary flex items-center justify-center shrink-0 lg-spring';
    closeBtn.setAttribute('aria-label', 'Close Support PoDha modal');
    closeBtn.textContent = '×';
    closeBtn.addEventListener('click', closeModal);

    header.appendChild(titleWrap);
    header.appendChild(closeBtn);

    const desc = document.createElement('p');
    desc.className = 'text-xs text-[#a1a7a5] leading-relaxed';
    desc.textContent = 'PoDha stays 100% free with zero paywalls, forced logins, or intrusive ads. Optional contributions go directly toward domain and hosting costs.';

    shell.appendChild(header);
    shell.appendChild(desc);

    if (isPlaceholderUpi(PODHA_SUPPORT_CONFIG.upiId)) {
      const soonBox = document.createElement('div');
      soonBox.className = 'rounded-2xl bg-white/[0.04] border border-white/10 p-5 text-center space-y-2';

      const soonTitle = document.createElement('div');
      soonTitle.className = 'text-sm font-bold text-[#f4f5f4]';
      soonTitle.textContent = 'UPI details coming soon';

      const soonSub = document.createElement('p');
      soonSub.className = 'text-xs text-[#a1a7a5] leading-relaxed';
      soonSub.textContent = 'Direct UPI contribution details are being configured. Sharing PoDha with classmates is the best way to help right now.';

      soonBox.appendChild(soonTitle);
      soonBox.appendChild(soonSub);
      shell.appendChild(soonBox);
    } else {
      // Preset Amount Chips
      const chipGrid = document.createElement('div');
      chipGrid.className = 'grid grid-cols-4 gap-2';

      PRESET_AMOUNTS.forEach(preset => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.setAttribute('data-support-preset', String(preset));
        btn.textContent = preset === 'custom' ? 'Custom' : `₹${preset}`;
        btn.addEventListener('click', () => {
          selectedPreset = preset;
          refreshModalPaymentState();
          if (preset === 'custom' && customInputEl) {
            customInputEl.focus();
          }
        });
        chipGrid.appendChild(btn);
      });
      shell.appendChild(chipGrid);

      // Custom Amount Input
      customWrapEl = document.createElement('div');
      customWrapEl.className = 'hidden';
      const customInner = document.createElement('div');
      customInner.className = 'flex items-center gap-2 rounded-xl obs-input px-3 min-h-[42px]';
      const prefix = document.createElement('span');
      prefix.className = 'text-xs font-mono text-[#a1a7a5]';
      prefix.textContent = '₹';
      customInputEl = document.createElement('input');
      customInputEl.type = 'number';
      customInputEl.inputMode = 'numeric';
      customInputEl.min = '1';
      customInputEl.max = '100000';
      customInputEl.placeholder = 'Optional amount (leave blank for open QR)';
      customInputEl.className = 'flex-1 min-w-0 bg-transparent text-sm font-mono tabular-nums text-[#f4f5f4] focus:outline-none';
      customInputEl.addEventListener('input', refreshModalPaymentState);
      customInner.appendChild(prefix);
      customInner.appendChild(customInputEl);
      customWrapEl.appendChild(customInner);
      shell.appendChild(customWrapEl);

      // Crisp White Quiet-Zone QR Frame
      const qrCard = document.createElement('div');
      qrCard.className = 'rounded-2xl bg-white/[0.03] border border-white/10 p-4 flex flex-col items-center gap-2.5';

      qrSlotEl = document.createElement('div');
      qrSlotEl.className = 'p-2 rounded-xl bg-white shadow-lg flex items-center justify-center';

      amountHintEl = document.createElement('div');
      amountHintEl.className = 'text-[11px] font-mono tabular-nums text-[#a1a7a5] text-center';

      qrCard.appendChild(qrSlotEl);
      qrCard.appendChild(amountHintEl);
      shell.appendChild(qrCard);

      // UPI ID Copy Row + Open UPI App CTA
      const upiRow = document.createElement('div');
      upiRow.className = 'rounded-xl bg-[#0d1012] border border-white/10 px-3 py-2 flex items-center justify-between gap-2';

      const upiText = document.createElement('span');
      upiText.className = 'text-xs font-mono text-[#f4f5f4] truncate select-all';
      upiText.textContent = PODHA_SUPPORT_CONFIG.upiId;

      copyBtnEl = document.createElement('button');
      copyBtnEl.type = 'button';
      copyBtnEl.className = 'px-3 min-h-[32px] rounded-lg btn-ink-secondary text-[11px] font-semibold shrink-0 lg-spring';
      copyBtnEl.textContent = 'Copy UPI ID';
      copyBtnEl.addEventListener('click', copyUpiId);

      upiRow.appendChild(upiText);
      upiRow.appendChild(copyBtnEl);
      shell.appendChild(upiRow);

      openUpiLinkEl = document.createElement('a');
      openUpiLinkEl.href = buildUpiUri(PODHA_SUPPORT_CONFIG, selectedPreset);
      openUpiLinkEl.className = 'w-full min-h-[42px] rounded-xl btn-ink-primary text-xs font-semibold inline-flex items-center justify-center lg-spring';
      openUpiLinkEl.textContent = 'Open UPI App';
      shell.appendChild(openUpiLinkEl);
    }

    backdrop.appendChild(shell);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) closeModal();
    });

    document.body.appendChild(backdrop);
    modalEl = backdrop;
    refreshModalPaymentState();
  }

  async function copyUpiId() {
    if (isPlaceholderUpi(PODHA_SUPPORT_CONFIG.upiId)) return;
    const text = PODHA_SUPPORT_CONFIG.upiId.trim();
    let ok = false;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        ok = true;
      }
    } catch (_) {}

    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch (_) {}
    }

    if (copyBtnEl) {
      copyBtnEl.textContent = ok ? 'Copied' : 'Select ID';
      setTimeout(() => {
        if (copyBtnEl) copyBtnEl.textContent = 'Copy UPI ID';
      }, 2000);
    }
    if (ok && global.PodhaCore && typeof global.PodhaCore.showToast === 'function') {
      global.PodhaCore.showToast('Copied UPI ID to clipboard', 'emerald');
    }
  }

  function openModal() {
    ensureSupportModal();
    if (!modalEl) return;
    refreshModalPaymentState();
    modalEl.classList.remove('hidden');
  }

  function closeModal() {
    if (!modalEl) return;
    modalEl.classList.add('hidden');
  }

  function init() {
    if (typeof document === 'undefined') return;
    document.querySelectorAll('[data-open-support]').forEach(el => {
      if (el.dataset.supportWired === 'true') return;
      el.dataset.supportWired = 'true';
      el.addEventListener('click', (e) => {
        e.preventDefault();
        openModal();
      });
    });

    if (!initialized) {
      initialized = true;
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && modalEl && !modalEl.classList.contains('hidden')) {
          closeModal();
        }
      });
    }
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }

  const PodhaSupport = {
    PODHA_SUPPORT_CONFIG,
    isPlaceholderUpi,
    sanitizeAmountString,
    buildUpiUri,
    generateQrMatrix,
    createQrSvgElement,
    openModal,
    closeModal,
    init
  };

  global.PodhaSupport = PodhaSupport;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = PodhaSupport;
  }
})(typeof window !== 'undefined' ? window : globalThis);
