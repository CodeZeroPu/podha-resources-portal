/**
 * PoDha ICSE — World Tree White-Ink Archival Canvas Engine (js/world-tree-canvas.js)
 *
 * Pure vanilla HTML5 Canvas 2D physical light & ink simulation (zero external libraries):
 *  - Frame-rate-independent analytical critically damped 2D spring lamp + velocity-reactive Z height
 *  - Connected spline graph with smoothed joint vertex normals (zero segment seams)
 *  - Bidirectional wrap-around Lambertian + Lommel-Seeliger terminator shading with linear-gradient spans
 *  - Softened inverse-square attenuation + 0.30x offscreen angularly-feathered penumbra occlusion buffer
 *  - Spatial Gaussian proximity excitation + parent/child graph energy diffusion + hysteresis decay
 *  - Offscreen cached archival paper tooth & resting charcoal etching layer
 *  - Auto-pauses on document.hidden, dims smoothly on dense working views/modals, static render under prefers-reduced-motion
 *  - Hidden-by-default Light & Ink tuner mounted ONLY when ?tuner=1 is in the URL
 */
(function (global) {
  'use strict';

  const INK_TINTS = {
    chalk:  { r: 246, g: 247, b: 248, label: 'Pure Chalk' },
    ivory:  { r: 243, g: 240, b: 232, label: 'Warm Ivory' },
    silver: { r: 226, g: 233, b: 238, label: 'Cool Silver' }
  };

  const config = {
    lampPower: 1.18,
    lightHeightZ: 76,
    softness: 1.0,        // Penumbra feather & inverse-square softening multiplier
    inkDensity: 1.05,     // Living contour hatching & micro-fiber density
    diffusionFlow: 0.72,  // Graph diffusion coupling along connected branches/roots
    trailSeconds: 2.8,    // Exponential decay half-life after lamp leaves
    occlusionRays: true,  // Offscreen feathered volumetric penumbra beams
    tintKey: 'ivory',
    seed: 20261231
  };

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function lerp(a, b, t) {
    return a + (b - a) * t;
  }

  function smoothstep(edge0, edge1, x) {
    if (edge0 === edge1) return x < edge0 ? 0 : 1;
    const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
    return t * t * (3 - 2 * t);
  }

  /* Deterministic Mulberry32 PRNG */
  function createRng(seed) {
    let a = (seed >>> 0) || 1;
    return function () {
      a |= 0;
      a = (a + 0x6d2b79f5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /**
   * Frame-rate-independent analytical critically damped 1D spring step.
   * Unconditionally stable for any dt > 0 with zero overshoot.
   */
  function stepCriticallyDamped1D(pos, vel, target, omega, dt) {
    const e = Math.exp(-omega * dt);
    const diff = pos - target;
    const temp = vel + omega * diff;
    const nextPos = target + (diff + temp * dt) * e;
    const nextVel = (vel - temp * omega * dt) * e;
    return [nextPos, nextVel];
  }

  /**
   * Exact squared distance from point (px, py) to line segment (x1,y1)-(x2,y2).
   */
  function distSqToChord(px, py, x1, y1, x2, y2) {
    const vx = x2 - x1;
    const vy = y2 - y1;
    const wx = px - x1;
    const wy = py - y1;
    const lenSq = vx * vx + vy * vy;
    if (lenSq <= 1e-6) return wx * wx + wy * wy;
    const t = clamp((wx * vx + wy * vy) / lenSq, 0, 1);
    const dx = wx - t * vx;
    const dy = wy - t * vy;
    return dx * dx + dy * dy;
  }

  /**
   * Ray-segment intersection with cylinder radius dilation for soft penumbra casting.
   */
  function rayOccluderHit(ox, oy, dx, dy, maxDist, seg) {
    const vx = seg.x2 - seg.x1;
    const vy = seg.y2 - seg.y1;
    const denom = dx * vy - dy * vx;
    if (Math.abs(denom) < 1e-5) return -1;

    const wx = seg.x1 - ox;
    const wy = seg.y1 - oy;
    const t = (wx * vy - wy * vx) / denom;
    if (t <= 6 || t >= maxDist) return -1;

    const u = (wx * dy - wy * dx) / denom;
    const pad = clamp((seg.rMid * 0.55) / (seg.len || 1), 0.02, 0.22);
    if (u < -pad || u > 1 + pad) return -1;
    return t;
  }

  // Runtime state (only active in browser DOM)
  let canvas = null;
  let ctx = null;
  let occCanvas = null;
  let occCtx = null;
  let baseCacheCanvas = null;
  let baseCacheCtx = null;
  let baseCacheScaleY = 1;
  let paperPatternCanvas = null;

  let viewWidth = 1280;
  let viewHeight = 800;
  let docWidth = 1280;
  let docHeight = 2600;
  let dpr = 1;

  let segments = [];
  let occluders = [];
  let dustMotes = [];
  let canopySpecks = [];
  let diffusionScratch = new Float32Array(0);

  let rafId = 0;
  let isRunning = false;
  let reducedMotionQuery = null;
  let isReducedMotion = false;
  let lastFrameTime = 0;
  let smoothScrollY = 0;
  let currentCanvasOpacity = 1;

  const lamp = {
    x: 720,
    y: 340,
    vx: 0,
    vy: 0,
    z: config.lightHeightZ,
    targetX: 720,
    targetY: 340,
    pointerActive: false,
    lastPointerTime: 0
  };

  /* ==========================================================================
     1. PROCEDURAL TREE GRAPH & SMOOTHED VERTEX NORMALS
     ========================================================================== */
  function addSegment(opts, rng) {
    let t1x = opts.cx - opts.x1;
    let t1y = opts.cy - opts.y1;
    const l1 = Math.hypot(t1x, t1y) || 1;
    t1x /= l1;
    t1y /= l1;

    let t2x = opts.x2 - opts.cx;
    let t2y = opts.y2 - opts.cy;
    const l2 = Math.hypot(t2x, t2y) || 1;
    t2x /= l2;
    t2y /= l2;

    const dx = opts.x2 - opts.x1;
    const dy = opts.y2 - opts.y1;
    const len = Math.hypot(dx, dy) || 1;
    const tx = dx / len;
    const ty = dy / len;

    // Quadratic Bezier midpoint at t = 0.5
    const mx = 0.25 * opts.x1 + 0.5 * opts.cx + 0.25 * opts.x2;
    const my = 0.25 * opts.y1 + 0.5 * opts.cy + 0.25 * opts.y2;

    const rMid = (opts.r1 + opts.r2) * 0.5;
    const hatchCount = opts.r1 > 12 ? 7 : (opts.r1 > 4.5 ? 5 : 3);
    const hatchOffsets = new Float32Array(hatchCount);
    const hatchStarts = new Float32Array(hatchCount);
    const hatchEnds = new Float32Array(hatchCount);
    for (let i = 0; i < hatchCount; i++) {
      hatchOffsets[i] = (rng() - 0.5) * 1.48;
      const st = rng() * 0.52;
      hatchStarts[i] = st;
      hatchEnds[i] = Math.min(1, st + 0.30 + rng() * 0.48);
    }

    const fiberCount = opts.r1 > 14 ? 8 : (opts.r1 > 5.5 ? 5 : 3);
    const fiberT = new Float32Array(fiberCount);
    const fiberLen = new Float32Array(fiberCount);
    const fiberSpread = new Float32Array(fiberCount);
    for (let i = 0; i < fiberCount; i++) {
      fiberT[i] = 0.08 + rng() * 0.84;
      fiberLen[i] = 2.2 + rng() * (opts.r1 > 10 ? 6.2 : 3.4);
      fiberSpread[i] = (rng() - 0.5) * 1.25;
    }

    const idx = segments.length;
    const seg = {
      idx,
      parentIdx: opts.parentIdx !== undefined ? opts.parentIdx : -1,
      children: [],
      x1: opts.x1, y1: opts.y1,
      cx: opts.cx, cy: opts.cy,
      x2: opts.x2, y2: opts.y2,
      mx, my,
      minY: Math.min(opts.y1, opts.cy, opts.y2) - rMid - 8,
      maxY: Math.max(opts.y1, opts.cy, opts.y2) + rMid + 8,
      len,
      tx, ty,
      t1x, t1y,
      t2x, t2y,
      n1x: -t1y, n1y: t1x,
      nmx: -ty,  nmy: tx,
      n2x: -t2y, n2y: t2x,
      r1: opts.r1,
      r2: opts.r2,
      rMid,
      depth: opts.depth,
      layer: opts.layer,
      energy: 0,
      hatchOffsets,
      hatchStarts,
      hatchEnds,
      fiberT,
      fiberLen,
      fiberSpread
    };

    segments.push(seg);
    if (seg.parentIdx >= 0 && segments[seg.parentIdx]) {
      segments[seg.parentIdx].children.push(idx);
    }
    if (rMid >= 8.5 && opts.depth <= 2) {
      occluders.push(seg);
    }
    return idx;
  }

  /**
   * Averages spline tangents across parent/child joints so vertex normals
   * transition continuously with zero inter-segment shading seams.
   */
  function computeSmoothedVertexNormals() {
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];

      // Smooth start joint normal with parent's outgoing tangent
      if (s.parentIdx >= 0) {
        const p = segments[s.parentIdx];
        // Weight parent's tangent more strongly when radii are continuous
        const wParent = clamp(s.r1 / Math.max(p.r2, 0.5), 0.35, 1.0);
        let ax = s.t1x + p.t2x * wParent;
        let ay = s.t1y + p.t2y * wParent;
        const al = Math.hypot(ax, ay);
        if (al > 1e-4) {
          ax /= al;
          ay /= al;
          s.n1x = -ay;
          s.n1y = ax;
        }
      }

      // Smooth end joint normal with radius-weighted child tangents
      if (s.children.length > 0) {
        let ax = s.t2x * s.r2;
        let ay = s.t2y * s.r2;
        for (let k = 0; k < s.children.length; k++) {
          const ch = segments[s.children[k]];
          ax += ch.t1x * ch.r1;
          ay += ch.t1y * ch.r1;
        }
        const al = Math.hypot(ax, ay);
        if (al > 1e-4) {
          ax /= al;
          ay /= al;
          s.n2x = -ay;
          s.n2y = ax;
        }
      }

      // Midpoint normal blended smoothly
      let mx = s.n1x + s.n2x;
      let my = s.n1y + s.n2y;
      const ml = Math.hypot(mx, my);
      if (ml > 1e-4) {
        s.nmx = mx / ml;
        s.nmy = my / ml;
      } else {
        s.nmx = -s.ty;
        s.nmy = s.tx;
      }
    }

    // Second pass: lock continuation child start normal to parent's smoothed end normal
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];
      if (s.parentIdx >= 0) {
        const p = segments[s.parentIdx];
        if (p.children.length === 1 || p.children[0] === i) {
          const dot = s.n1x * p.n2x + s.n1y * p.n2y;
          if (dot > 0.65) {
            s.n1x = p.n2x;
            s.n1y = p.n2y;
            let mx = s.n1x + s.n2x;
            let my = s.n1y + s.n2y;
            const ml = Math.hypot(mx, my) || 1;
            s.nmx = mx / ml;
            s.nmy = my / ml;
          }
        }
      }
    }
  }

  function buildWorldTreeGraph(width, height, viewportH, seed) {
    segments = [];
    occluders = [];
    canopySpecks = [];
    dustMotes = [];

    docWidth = Math.max(width, 320);
    docHeight = Math.max(height, Math.round(viewportH * 2.35), 2100);

    const rng = createRng(seed);
    const isMobile = docWidth < 768;

    // Anchor right-of-center on desktop so hero headline & search breathe cleanly
    const baseX = isMobile ? docWidth * 0.58 : docWidth * 0.63;
    const groundY = Math.min(Math.max(viewportH * 0.94, 700), 980);
    const trunkTopY = Math.max(viewportH * 0.25, 200);
    const baseRadius = isMobile
      ? Math.min(docWidth * 0.082, 36)
      : Math.min(docWidth * 0.043, 56);

    // A. Ancient Gnarled Trunk Spine (finely subdivided into 10 smooth spans)
    const trunkSteps = 10;
    let curX = baseX;
    let curY = groundY + 115;
    let curR = baseRadius * 1.16;
    let prevTrunkIdx = -1;
    const trunkNodes = [];

    for (let i = 0; i < trunkSteps; i++) {
      const t = (i + 1) / trunkSteps;
      const nextY = lerp(groundY + 115, trunkTopY, t);
      const sway = Math.sin(t * Math.PI * 1.55 + 0.35) * (isMobile ? 20 : 38) + (rng() - 0.5) * 18;
      const nextX = baseX + sway * (1 - t * 0.16);
      const nextR = lerp(baseRadius * 1.16, baseRadius * 0.42, Math.pow(t, 0.80));
      const cx = (curX + nextX) * 0.5 + (rng() - 0.5) * 15;
      const cy = (curY + nextY) * 0.5;

      prevTrunkIdx = addSegment({
        parentIdx: prevTrunkIdx,
        x1: curX, y1: curY, cx, cy, x2: nextX, y2: nextY,
        r1: curR, r2: nextR, depth: 0, layer: 'trunk'
      }, rng);

      trunkNodes.push({ x: nextX, y: nextY, r: nextR, idx: prevTrunkIdx });
      curX = nextX;
      curY = nextY;
      curR = nextR;
    }

    // B. Fluted Buttress Root Flares
    const baseAnchorIdx = trunkNodes[0] ? trunkNodes[0].idx : -1;
    for (let b = -2; b <= 2; b++) {
      if (b === 0) continue;
      const dir = b < 0 ? -1 : 1;
      const spread = (Math.abs(b) * 0.68 + rng() * 0.38) * baseRadius * 2.15;
      const fx1 = baseX + dir * baseRadius * 0.34;
      const fy1 = groundY - baseRadius * (1.35 + rng() * 1.0);
      const fx2 = baseX + dir * (baseRadius * 0.78 + spread);
      const fy2 = groundY + 135 + rng() * 105;
      const cx = fx1 + dir * spread * 0.28;
      const cy = lerp(fy1, fy2, 0.60);
      addSegment({
        parentIdx: baseAnchorIdx,
        x1: fx1, y1: fy1, cx, cy, x2: fx2, y2: fy2,
        r1: baseRadius * (0.36 - Math.abs(b) * 0.055),
        r2: baseRadius * 0.11,
        depth: 1,
        layer: 'root'
      }, rng);
    }

    // C. Towering Asymmetrical Canopy & Fine Etched Twig Lace
    function growBranch(parentIdx, x, y, angle, length, radius, depth, maxDepth) {
      if (depth > maxDepth || radius < 0.46 || length < 10) return;

      const bend = (rng() - 0.5) * 0.46;
      const x2 = x + Math.cos(angle) * length;
      const y2 = y + Math.sin(angle) * length;
      const midAngle = angle + bend * 0.52;
      const cx = x + Math.cos(midAngle) * (length * 0.52);
      const cy = y + Math.sin(midAngle) * (length * 0.52);
      const r2 = radius * lerp(0.62, 0.75, rng());

      const myIdx = addSegment({
        parentIdx,
        x1: x, y1: y, cx, cy, x2, y2,
        r1: radius, r2, depth, layer: 'canopy'
      }, rng);

      if (depth >= maxDepth - 1 && rng() > 0.48) {
        canopySpecks.push({
          bx: x2 + (rng() - 0.5) * 30,
          by: y2 + (rng() - 0.5) * 24,
          phase: rng() * Math.PI * 2,
          amp: 3.5 + rng() * 8.5,
          speed: 0.32 + rng() * 0.48,
          size: 0.8 + rng() * 1.45
        });
      }

      const forkCount = depth <= 2 ? (rng() > 0.26 ? 2 : 3) : (rng() > 0.44 ? 2 : 1);
      for (let f = 0; f < forkCount; f++) {
        const spread = forkCount === 1
          ? (rng() - 0.5) * 0.44
          : (f - (forkCount - 1) * 0.5) * (0.46 + rng() * 0.38) + (rng() - 0.5) * 0.18;
        let nextAngle = angle + spread;
        if (nextAngle > 0.32) nextAngle -= 0.24;
        growBranch(
          myIdx,
          x2, y2,
          nextAngle,
          length * lerp(0.69, 0.84, rng()),
          r2 * lerp(0.84, 0.96, rng()),
          depth + 1,
          maxDepth
        );
      }
    }

    const crownMaxDepth = isMobile ? 5 : 6;
    const topNode = trunkNodes[trunkNodes.length - 1];
    const primaryBoughs = [
      { angle: -Math.PI * 0.83, len: isMobile ? 104 : 218, rScale: 0.56 },
      { angle: -Math.PI * 0.63, len: isMobile ? 114 : 208, rScale: 0.54 },
      { angle: -Math.PI * 0.46, len: isMobile ? 98  : 192, rScale: 0.50 },
      { angle: -Math.PI * 0.25, len: isMobile ? 102 : 204, rScale: 0.52 },
      { angle: -Math.PI * 0.08, len: isMobile ? 82  : 172, rScale: 0.42 }
    ];

    primaryBoughs.forEach(b => {
      growBranch(
        topNode.idx,
        topNode.x + (rng() - 0.5) * 10,
        topNode.y + (rng() - 0.5) * 14,
        b.angle + (rng() - 0.5) * 0.12,
        b.len * lerp(0.92, 1.10, rng()),
        topNode.r * b.rScale,
        1,
        crownMaxDepth
      );
    });

    // Mid-trunk heritage limbs
    const midNode = trunkNodes[Math.floor(trunkNodes.length * 0.58)];
    growBranch(midNode.idx, midNode.x - midNode.r * 0.45, midNode.y, -Math.PI * 0.88 + (rng() - 0.5) * 0.1, isMobile ? 92 : 185, midNode.r * 0.42, 1, crownMaxDepth - 1);
    growBranch(midNode.idx, midNode.x + midNode.r * 0.45, midNode.y - 14, -Math.PI * 0.12 + (rng() - 0.5) * 0.1, isMobile ? 80 : 162, midNode.r * 0.36, 1, crownMaxDepth - 1);

    // D. Deep Subterranean Roots (flowing down behind below-the-fold sections)
    function growRoot(parentIdx, x, y, angle, length, radius, depth, maxDepth) {
      if (depth > maxDepth || radius < 0.44 || length < 16 || y > docHeight + 90) return;

      const sway = (rng() - 0.5) * 0.40;
      const x2 = x + Math.cos(angle) * length;
      const y2 = y + Math.sin(angle) * length;
      const midA = angle + sway * 0.65;
      const cx = x + Math.cos(midA) * (length * 0.5);
      const cy = y + Math.sin(midA) * (length * 0.5);
      const r2 = radius * lerp(0.70, 0.85, rng());

      const myIdx = addSegment({
        parentIdx,
        x1: x, y1: y, cx, cy, x2, y2,
        r1: radius, r2, depth, layer: 'root'
      }, rng);

      const forks = depth <= 2 ? (rng() > 0.22 ? 2 : 3) : (rng() > 0.48 ? 2 : 1);
      for (let f = 0; f < forks; f++) {
        const delta = forks === 1
          ? (rng() - 0.5) * 0.34
          : (f - (forks - 1) * 0.5) * (0.34 + rng() * 0.32) + (rng() - 0.5) * 0.16;
        const nextAngle = lerp(angle + delta, Math.PI * 0.5, 0.17);
        growRoot(
          myIdx,
          x2, y2,
          clamp(nextAngle, 0.20, Math.PI - 0.20),
          length * lerp(0.77, 0.94, rng()),
          r2 * lerp(0.84, 0.96, rng()),
          depth + 1,
          maxDepth
        );
      }
    }

    const rootMaxDepth = isMobile ? 5 : 6;
    const primaryRoots = [
      { angle: Math.PI * 0.78, len: isMobile ? 142 : 220, rScale: 0.40 },
      { angle: Math.PI * 0.64, len: isMobile ? 182 : 270, rScale: 0.46 },
      { angle: Math.PI * 0.51, len: isMobile ? 208 : 296, rScale: 0.54 },
      { angle: Math.PI * 0.38, len: isMobile ? 172 : 256, rScale: 0.45 },
      { angle: Math.PI * 0.24, len: isMobile ? 134 : 208, rScale: 0.38 }
    ];

    primaryRoots.forEach((rt, idx) => {
      const offsetX = (idx - 2) * (baseRadius * 0.35);
      growRoot(
        baseAnchorIdx,
        baseX + offsetX,
        groundY + 96 + Math.abs(idx - 2) * 12,
        rt.angle + (rng() - 0.5) * 0.09,
        rt.len * lerp(0.90, 1.10, rng()),
        baseRadius * rt.rScale,
        1,
        rootMaxDepth
      );
    });

    // E. Airborne Tyndall Dust Motes
    const moteCount = isMobile ? 42 : 72;
    for (let i = 0; i < moteCount; i++) {
      dustMotes.push({
        x: rng() * docWidth,
        y: rng() * docHeight,
        vx: (rng() - 0.5) * 6.2,
        vy: (rng() - 0.5) * 4.4 - 1.2,
        size: 0.65 + rng() * 1.35,
        alpha: 0.22 + rng() * 0.55
      });
    }

    computeSmoothedVertexNormals();
    diffusionScratch = new Float32Array(segments.length);
  }

  /* ==========================================================================
     2. OFFSCREEN ARCHIVAL PAPER TOOTH & RESTING ETCHING CACHE
     ========================================================================== */
  function buildPaperPattern() {
    if (typeof document === 'undefined') return;
    const size = 160;
    const off = document.createElement('canvas');
    off.width = size;
    off.height = size;
    const octx = off.getContext('2d');
    if (!octx) return;

    const img = octx.createImageData(size, size);
    const rng = createRng(91823);
    for (let i = 0; i < img.data.length; i += 4) {
      const v = Math.floor(140 + rng() * 115);
      img.data[i] = v;
      img.data[i + 1] = v;
      img.data[i + 2] = v;
      img.data[i + 3] = Math.floor(rng() * 13); // ultra-subtle archival rag tooth
    }
    octx.putImageData(img, 0, 0);

    octx.strokeStyle = 'rgba(255,255,255,0.022)';
    octx.lineWidth = 0.6;
    for (let y = 0; y < size; y += 8) {
      if (rng() > 0.5) {
        octx.beginPath();
        octx.moveTo(0, y + (rng() - 0.5));
        octx.lineTo(size, y + (rng() - 0.5));
        octx.stroke();
      }
    }
    paperPatternCanvas = off;
  }

  /**
   * Pre-renders the resting obsidian charcoal core & whisper-faint base etching
   * onto an offscreen canvas (rebuilt ONLY on resize or Re-grow Tree).
   */
  function rebuildRestingTreeCache() {
    if (typeof document === 'undefined') return;
    if (!baseCacheCanvas) {
      baseCacheCanvas = document.createElement('canvas');
      baseCacheCtx = baseCacheCanvas.getContext('2d');
    }
    if (!baseCacheCtx) return;

    const maxOffscreenH = 3600;
    const targetH = Math.min(Math.ceil(docHeight), maxOffscreenH);
    baseCacheScaleY = targetH / Math.max(docHeight, 1);

    baseCacheCanvas.width = Math.max(1, Math.ceil(docWidth));
    baseCacheCanvas.height = Math.max(1, targetH);

    const bctx = baseCacheCtx;
    bctx.setTransform(1, 0, 0, baseCacheScaleY, 0, 0);
    bctx.clearRect(0, 0, docWidth, docHeight);
    bctx.lineCap = 'round';

    const tint = INK_TINTS[config.tintKey] || INK_TINTS.ivory;
    const inkRGB = `${tint.r},${tint.g},${tint.b}`;

    // Pass A: Dark charcoal occlusion core for thick limbs
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];
      if (s.rMid < 2.6) continue;
      bctx.strokeStyle = 'rgba(5,6,7,0.94)';
      bctx.lineWidth = (s.r1 + s.r2) * 0.96;
      bctx.beginPath();
      bctx.moveTo(s.x1, s.y1);
      bctx.quadraticCurveTo(s.cx, s.cy, s.x2, s.y2);
      bctx.stroke();
    }

    // Pass B: Whisper-faint resting silverpoint contour under-drawing
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];
      const baseAlpha = s.layer === 'trunk' ? 0.088 : (s.depth <= 2 ? 0.072 : 0.052);
      bctx.strokeStyle = `rgba(${inkRGB},${baseAlpha})`;
      if (s.rMid >= 2.6) {
        bctx.lineWidth = 0.72;
        // +N resting rim
        bctx.beginPath();
        bctx.moveTo(s.x1 + s.n1x * s.r1 * 0.88, s.y1 + s.n1y * s.r1 * 0.88);
        bctx.quadraticCurveTo(
          s.cx + s.nmx * s.rMid * 0.88,
          s.cy + s.nmy * s.rMid * 0.88,
          s.x2 + s.n2x * s.r2 * 0.88,
          s.y2 + s.n2y * s.r2 * 0.88
        );
        bctx.stroke();
        // -N resting rim
        bctx.beginPath();
        bctx.moveTo(s.x1 - s.n1x * s.r1 * 0.88, s.y1 - s.n1y * s.r1 * 0.88);
        bctx.quadraticCurveTo(
          s.cx - s.nmx * s.rMid * 0.88,
          s.cy - s.nmy * s.rMid * 0.88,
          s.x2 - s.n2x * s.r2 * 0.88,
          s.y2 - s.n2y * s.r2 * 0.88
        );
        bctx.stroke();
      } else {
        bctx.lineWidth = Math.max(0.42, s.rMid * 0.88);
        bctx.beginPath();
        bctx.moveTo(s.x1, s.y1);
        bctx.quadraticCurveTo(s.cx, s.cy, s.x2, s.y2);
        bctx.stroke();
      }
    }
  }

  /* ==========================================================================
     3. CONTINUOUS BIDIRECTIONAL SHADING & SOFT PENUMBRA OCCLUSION
     ========================================================================== */
  /**
   * Evaluates wrap-around Lambertian + Lommel-Seeliger-style terminator roll-off
   * for both +N and -N cylindrical rims at a vertex (px, py).
   */
  function evaluateVertexRimLighting(px, py, nx, ny, lx, ly, lz, r0Sq, softSq, maxRangeSq, power) {
    const dx = lx - px;
    const dy = ly - py;
    const d2 = dx * dx + dy * dy;
    if (d2 >= maxRangeSq) return [0, 0, 0];

    const z2 = lz * lz;
    const dist3D = Math.sqrt(d2 + z2) || 1;
    const windowFade = 1 - smoothstep(maxRangeSq * 0.16, maxRangeSq, d2);
    const attenCore = r0Sq * 0.55;
    const invSq = ((power * attenCore) / (attenCore + d2 + z2 + softSq)) * windowFade;

    // 3D directional cosine with elevated light (0.30 * lz gives overhead relief)
    const cosPlus = (nx * dx + ny * dy + 0.30 * lz) / dist3D;
    const cosMinus = (-nx * dx - ny * dy + 0.30 * lz) / dist3D;

    // Wrap-around + Lommel-Seeliger roll-off prevents harsh terminator clipping
    const wrapPlus = smoothstep(-0.44, 0.90, cosPlus);
    const lsPlus = wrapPlus / (0.62 + 0.38 * wrapPlus);
    const specPlus = Math.pow(smoothstep(0.32, 0.98, cosPlus), 2.3) * 0.26;

    const wrapMinus = smoothstep(-0.44, 0.90, cosMinus);
    const lsMinus = wrapMinus / (0.62 + 0.38 * wrapMinus);
    const specMinus = Math.pow(smoothstep(0.32, 0.98, cosMinus), 2.3) * 0.26;

    const rimPlus = clamp(invSq * (0.09 + lsPlus * 0.68 + specPlus), 0, 0.95);
    const rimMinus = clamp(invSq * (0.09 + lsMinus * 0.68 + specMinus), 0, 0.95);
    return [rimPlus, rimMinus, invSq];
  }

  /**
   * Renders soft angularly-feathered volumetric occlusion beams onto a ~0.30x
   * offscreen buffer so trunk/bough shadows cast realistic soft penumbras.
   */
  const RAY_SAMPLES = 96;
  const rawRayDists = new Float32Array(RAY_SAMPLES);
  const smoothRayDists = new Float32Array(RAY_SAMPLES);

  function renderSoftOcclusionBuffer(screenLx, screenLy, docLx, docLy, scrollY, maxRadius, inkRGB, power) {
    if (!occCanvas) {
      occCanvas = document.createElement('canvas');
      occCtx = occCanvas.getContext('2d');
    }
    if (!occCtx) return;

    const scale = 0.30;
    const ow = Math.max(64, Math.round(viewWidth * scale));
    const oh = Math.max(64, Math.round(viewHeight * scale));
    if (occCanvas.width !== ow || occCanvas.height !== oh) {
      occCanvas.width = ow;
      occCanvas.height = oh;
    }

    occCtx.clearRect(0, 0, ow, oh);
    const vpTop = scrollY - 160;
    const vpBot = scrollY + viewHeight + 160;

    for (let i = 0; i < RAY_SAMPLES; i++) {
      const angle = (i / RAY_SAMPLES) * Math.PI * 2;
      const dx = Math.cos(angle);
      const dy = Math.sin(angle);
      let hit = maxRadius;

      for (let j = 0; j < occluders.length; j++) {
        const seg = occluders[j];
        if (seg.maxY < vpTop || seg.minY > vpBot) continue;
        const d = rayOccluderHit(docLx, docLy, dx, dy, hit, seg);
        if (d > 0 && d < hit) hit = d;
      }
      rawRayDists[i] = hit;
    }

    // Multi-pass circular angular feathering -> soft penumbra edges widening with distance
    const passes = Math.max(1, Math.round(2 * clamp(config.softness, 0.5, 2.0)));
    let src = rawRayDists;
    let dst = smoothRayDists;
    for (let p = 0; p < passes; p++) {
      for (let i = 0; i < RAY_SAMPLES; i++) {
        const prev = src[(i - 1 + RAY_SAMPLES) % RAY_SAMPLES];
        const curr = src[i];
        const next = src[(i + 1) % RAY_SAMPLES];
        dst[i] = prev * 0.24 + curr * 0.52 + next * 0.24;
      }
      if (p < passes - 1) {
        rawRayDists.set(dst);
        src = rawRayDists;
      }
    }

    const sx = screenLx * scale;
    const sy = screenLy * scale;
    const sr = maxRadius * scale;

    const fanGrad = occCtx.createRadialGradient(sx, sy, 0, sx, sy, sr);
    const peakAlpha = clamp(0.082 * power, 0.02, 0.14);
    fanGrad.addColorStop(0.0, `rgba(${inkRGB},${peakAlpha.toFixed(4)})`);
    fanGrad.addColorStop(0.28, `rgba(${inkRGB},${(peakAlpha * 0.48).toFixed(4)})`);
    fanGrad.addColorStop(0.66, `rgba(${inkRGB},${(peakAlpha * 0.14).toFixed(4)})`);
    fanGrad.addColorStop(1.0, `rgba(${inkRGB},0)`);

    occCtx.fillStyle = fanGrad;
    occCtx.beginPath();
    for (let i = 0; i < RAY_SAMPLES; i++) {
      const angle = (i / RAY_SAMPLES) * Math.PI * 2;
      const dist = smoothRayDists[i] * scale;
      const px = sx + Math.cos(angle) * dist;
      const py = sy + Math.sin(angle) * dist;
      if (i === 0) occCtx.moveTo(px, py);
      else occCtx.lineTo(px, py);
    }
    occCtx.closePath();
    occCtx.fill();

    // Composite smoothly upscaled penumbra light volume onto main canvas
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    if ('imageSmoothingQuality' in ctx) ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(occCanvas, 0, 0, viewWidth, viewHeight);
    ctx.restore();
  }

  /* ==========================================================================
     4. LIVING INK ENERGY HYSTERESIS & GRAPH DIFFUSION
     ========================================================================== */
  function updateEnergyAndGraphDiffusion(docLx, docLy, dt, sigmaSq, decayFactor) {
    const attackRate = 1 - Math.exp(-12.5 * dt);
    const cutoffDistSq = sigmaSq * 7.5;
    const amp = clamp(config.lampPower * 0.96, 0.45, 1.45);

    // Step 1: Spatial Gaussian proximity excitation + smooth exponential hysteresis
    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];
      const approxDx = docLx - s.mx;
      const approxDy = docLy - s.my;
      let target = 0;
      if (approxDx * approxDx + approxDy * approxDy < cutoffDistSq + s.len * s.len) {
        const chordDistSq = distSqToChord(docLx, docLy, s.x1, s.y1, s.x2, s.y2);
        if (chordDistSq < cutoffDistSq) {
          target = clamp(Math.exp(-chordDistSq / (2 * sigmaSq)) * amp, 0, 1);
        }
      }

      if (target > s.energy) {
        s.energy += (target - s.energy) * attackRate;
      } else {
        s.energy *= decayFactor;
      }
    }

    // Step 2: Connected parent/child graph diffusion (wet ink flowing ahead & behind)
    const coupling = clamp(config.diffusionFlow * 5.4 * dt, 0, 0.42);
    if (coupling > 0.0005 && segments.length > 0) {
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i < segments.length; i++) {
          const s = segments[i];
          let sum = 0;
          let count = 0;
          if (s.parentIdx >= 0) {
            sum += segments[s.parentIdx].energy * 1.08;
            count += 1.08;
          }
          for (let k = 0; k < s.children.length; k++) {
            sum += segments[s.children[k]].energy;
            count += 1;
          }
          if (count > 0) {
            const neighborAvg = sum / count;
            // Allow energy to propagate more eagerly outward into unlit connected twigs
            const rate = neighborAvg > s.energy ? coupling * 1.25 : coupling * 0.45;
            diffusionScratch[i] = clamp(s.energy + (neighborAvg - s.energy) * rate, 0, 1);
          } else {
            diffusionScratch[i] = s.energy;
          }
        }
        for (let i = 0; i < segments.length; i++) {
          segments[i].energy = diffusionScratch[i];
        }
      }
    }
  }

  /* ==========================================================================
     5. ADAPTIVE OPACITY & MAIN FRAME RENDERER
     ========================================================================== */
  function computeTargetCanvasOpacity() {
    if (typeof document === 'undefined' || !document.body) return 1;
    const viewerModal = document.getElementById('secureViewerModal');
    const chapterModal = document.getElementById('chapterProgressModal');
    const chatBackdrop = document.getElementById('studyChatBackdrop');
    const modalOpen =
      document.body.classList.contains('pdf-viewer-open') ||
      (viewerModal && !viewerModal.classList.contains('hidden')) ||
      (chapterModal && !chapterModal.classList.contains('hidden')) ||
      (chatBackdrop && !chatBackdrop.classList.contains('hidden'));

    if (modalOpen) return 0.16;

    const route = document.body.dataset.route || 'home';
    if (route === 'home') return 1.0;
    return 0.23; // Calm dimmed archival backdrop on dense working pages
  }

  function renderFrame(now, staticSnap) {
    if (!ctx || !canvas) return;

    const dt = staticSnap
      ? 0.016
      : clamp((now - (lastFrameTime || now - 16)) / 1000, 0.001, 0.05);
    lastFrameTime = now;

    // Smooth adaptive canvas opacity for dense working views & open modals
    const targetOpacity = computeTargetCanvasOpacity();
    if (staticSnap) {
      currentCanvasOpacity = targetOpacity;
    } else {
      currentCanvasOpacity += (targetOpacity - currentCanvasOpacity) * (1 - Math.exp(-8.5 * dt));
    }
    canvas.style.opacity = currentCanvasOpacity.toFixed(3);

    const rawScrollY = global.scrollY || global.pageYOffset || 0;
    if (staticSnap || Math.abs(rawScrollY - smoothScrollY) < 0.25) {
      smoothScrollY = rawScrollY;
    } else {
      smoothScrollY += (rawScrollY - smoothScrollY) * (1 - Math.exp(-26 * dt));
    }

    // Lamp spring target + organic suspended micro-drift
    const idleSec = (now - lamp.lastPointerTime) / 1000;
    const tSec = now * 0.001;
    let aimX = lamp.targetX;
    let aimY = lamp.targetY;
    let springOmega = 13.8;

    if (staticSnap) {
      lamp.x = viewWidth * (viewWidth < 768 ? 0.54 : 0.61);
      lamp.y = viewHeight * 0.36;
      lamp.vx = 0;
      lamp.vy = 0;
      lamp.z = config.lightHeightZ * 1.15;
    } else if (!lamp.pointerActive || idleSec > 4.6) {
      springOmega = 3.8;
      const anchorX = viewWidth * (viewWidth < 768 ? 0.54 : 0.61);
      const scrollRatio = clamp(smoothScrollY / Math.max(docHeight - viewHeight, 1), 0, 1);
      const anchorY = lerp(viewHeight * 0.40, viewHeight * 0.56, scrollRatio);
      aimX = anchorX + Math.sin(tSec * 0.38) * Math.min(viewWidth * 0.16, 148) + Math.cos(tSec * 0.83) * 18;
      aimY = anchorY + Math.cos(tSec * 0.31) * Math.min(viewHeight * 0.14, 105) + Math.sin(tSec * 0.71) * 14;
      const sx = stepCriticallyDamped1D(lamp.x, lamp.vx, aimX, springOmega, dt);
      const sy = stepCriticallyDamped1D(lamp.y, lamp.vy, aimY, springOmega, dt);
      lamp.x = sx[0]; lamp.vx = sx[1];
      lamp.y = sy[0]; lamp.vy = sy[1];
    } else {
      // Subtle suspended hand micro-breathing even while resting
      const microX = Math.sin(tSec * 1.15) * 4.8 + Math.cos(tSec * 2.05) * 1.8;
      const microY = Math.cos(tSec * 0.94) * 4.2 + Math.sin(tSec * 1.78) * 1.6;
      const sx = stepCriticallyDamped1D(lamp.x, lamp.vx, aimX + microX, springOmega, dt);
      const sy = stepCriticallyDamped1D(lamp.y, lamp.vy, aimY + microY, springOmega, dt);
      lamp.x = sx[0]; lamp.vx = sx[1];
      lamp.y = sy[0]; lamp.vy = sy[1];
    }

    // Velocity-reactive elevation Z (rises on fast sweeps, settles closer on slow study)
    if (!staticSnap) {
      const planarSpeed = Math.hypot(lamp.vx, lamp.vy);
      const breathZ = Math.sin(tSec * 1.25) * 3.2;
      const targetZ = config.lightHeightZ + breathZ + clamp(planarSpeed * 0.052, 0, 72);
      lamp.z += (targetZ - lamp.z) * (1 - Math.exp(-6.8 * dt));
    }

    const tint = INK_TINTS[config.tintKey] || INK_TINTS.ivory;
    const inkRGB = `${tint.r},${tint.g},${tint.b}`;
    const power = config.lampPower;
    const docLx = lamp.x;
    const docLy = lamp.y + smoothScrollY;
    const lz = Math.max(16, lamp.z);

    const r0 = Math.max(viewWidth, 740) * 0.28;
    const r0Sq = r0 * r0;
    const softSq = (46 * config.softness) * (46 * config.softness);
    const maxRange = Math.min(Math.max(viewWidth * 0.62, 440), 780) * Math.sqrt(Math.max(power, 0.5));
    const maxRangeSq = maxRange * maxRange;

    // Update living sketch ink energy & graph diffusion
    const sigma = (viewWidth < 768 ? 115 : 155) * Math.sqrt(clamp(config.softness, 0.6, 1.8));
    const decayFactor = staticSnap ? 0.92 : Math.exp(-dt / Math.max(config.trailSeconds, 0.35));
    updateEnergyAndGraphDiffusion(docLx, docLy, dt, sigma * sigma, decayFactor);

    ctx.clearRect(0, 0, viewWidth, viewHeight);

    // Pass 1: Softened inverse-square archival paper ambient scatter
    const paperGlowR = maxRange * 0.88;
    const paperGrad = ctx.createRadialGradient(lamp.x, lamp.y, 0, lamp.x, lamp.y, paperGlowR);
    const gPeak = clamp(0.068 * power, 0.02, 0.12);
    paperGrad.addColorStop(0.0, `rgba(${inkRGB},${gPeak.toFixed(4)})`);
    paperGrad.addColorStop(0.22, `rgba(${inkRGB},${(gPeak * 0.46).toFixed(4)})`);
    paperGrad.addColorStop(0.54, `rgba(${inkRGB},${(gPeak * 0.14).toFixed(4)})`);
    paperGrad.addColorStop(1.0, 'rgba(0,0,0,0)');
    ctx.fillStyle = paperGrad;
    ctx.fillRect(0, 0, viewWidth, viewHeight);

    // Pass 2: Soft offscreen angularly-feathered penumbra occlusion beams
    if (config.occlusionRays && !staticSnap) {
      renderSoftOcclusionBuffer(lamp.x, lamp.y, docLx, docLy, smoothScrollY, paperGlowR * 0.94, inkRGB, power);
    }

    // Pass 3: Single-blit resting charcoal core & silverpoint base etching from offscreen cache
    if (baseCacheCanvas && baseCacheCanvas.height > 0) {
      const srcY = clamp(smoothScrollY * baseCacheScaleY, 0, Math.max(0, baseCacheCanvas.height - 1));
      const srcH = Math.min(viewHeight * baseCacheScaleY, baseCacheCanvas.height - srcY);
      if (srcH > 1) {
        const dstH = srcH / baseCacheScaleY;
        ctx.drawImage(baseCacheCanvas, 0, srcY, baseCacheCanvas.width, srcH, 0, 0, docWidth, dstH);
      }
    }

    // Pass 4: Dynamic Smoothly-Shaded Illuminated Curves + Diffused Living Ink Fibers
    ctx.save();
    ctx.translate(0, -smoothScrollY);
    ctx.lineCap = 'round';

    const vpTop = smoothScrollY - 140;
    const vpBot = smoothScrollY + viewHeight + 140;
    const densityMul = config.inkDensity;
    const speedTaper = clamp(1 - Math.hypot(lamp.vx, lamp.vy) / 2600, 0.78, 1.08);

    for (let i = 0; i < segments.length; i++) {
      const s = segments[i];
      if (s.maxY < vpTop || s.minY > vpBot) continue;

      const eNorm = clamp(s.energy * densityMul, 0, 1.35);

      // Fast radial bounding skip if completely outside max light range and zero diffused energy
      const cdx = docLx - s.mx;
      const cdy = docLy - s.my;
      const centerDistSq = cdx * cdx + cdy * cdy;
      const boundR = maxRange + s.len;
      if (centerDistSq > boundR * boundR && eNorm < 0.025) continue;

      // Evaluate continuous per-vertex rim lighting at shared smoothed joints (x1,y1) and (x2,y2)
      const v1 = evaluateVertexRimLighting(s.x1, s.y1, s.n1x, s.n1y, docLx, docLy, lz, r0Sq, softSq, maxRangeSq, power);
      const v2 = evaluateVertexRimLighting(s.x2, s.y2, s.n2x, s.n2y, docLx, docLy, lz, r0Sq, softSq, maxRangeSq, power);

      const eBoost = smoothstep(0.02, 0.92, eNorm) * 0.24;
      const p1Plus = clamp(v1[0] + eBoost * 0.7, 0, 0.96);
      const p2Plus = clamp(v2[0] + eBoost * 0.7, 0, 0.96);
      const p1Minus = clamp(v1[1] + eBoost * 0.35, 0, 0.92);
      const p2Minus = clamp(v2[1] + eBoost * 0.35, 0, 0.92);

      if (s.rMid >= 2.6) {
        // +N cylindrical rim with continuous linear gradient across spline span
        if (p1Plus > 0.015 || p2Plus > 0.015) {
          const x1p = s.x1 + s.n1x * s.r1 * 0.88;
          const y1p = s.y1 + s.n1y * s.r1 * 0.88;
          const xmp = s.cx + s.nmx * s.rMid * 0.88;
          const ymp = s.cy + s.nmy * s.rMid * 0.88;
          const x2p = s.x2 + s.n2x * s.r2 * 0.88;
          const y2p = s.y2 + s.n2y * s.r2 * 0.88;

          const gradP = ctx.createLinearGradient(x1p, y1p, x2p, y2p);
          gradP.addColorStop(0, `rgba(${inkRGB},${p1Plus.toFixed(3)})`);
          gradP.addColorStop(1, `rgba(${inkRGB},${p2Plus.toFixed(3)})`);
          ctx.strokeStyle = gradP;
          ctx.lineWidth = (0.95 + smoothstep(0, 1.1, eNorm) * 1.35) * speedTaper;
          ctx.beginPath();
          ctx.moveTo(x1p, y1p);
          ctx.quadraticCurveTo(xmp, ymp, x2p, y2p);
          ctx.stroke();
        }

        // -N cylindrical rim (continuous soft wrap-around & bounce contour, never flipping!)
        if (p1Minus > 0.015 || p2Minus > 0.015) {
          const x1m = s.x1 - s.n1x * s.r1 * 0.88;
          const y1m = s.y1 - s.n1y * s.r1 * 0.88;
          const xmm = s.cx - s.nmx * s.rMid * 0.88;
          const ymm = s.cy - s.nmy * s.rMid * 0.88;
          const x2m = s.x2 - s.n2x * s.r2 * 0.88;
          const y2m = s.y2 - s.n2y * s.r2 * 0.88;

          const gradM = ctx.createLinearGradient(x1m, y1m, x2m, y2m);
          gradM.addColorStop(0, `rgba(${inkRGB},${p1Minus.toFixed(3)})`);
          gradM.addColorStop(1, `rgba(${inkRGB},${p2Minus.toFixed(3)})`);
          ctx.strokeStyle = gradM;
          ctx.lineWidth = (0.78 + smoothstep(0, 1.1, eNorm) * 0.95) * speedTaper;
          ctx.beginPath();
          ctx.moveTo(x1m, y1m);
          ctx.quadraticCurveTo(xmm, ymm, x2m, y2m);
          ctx.stroke();
        }
      } else {
        // Fine canopy twigs & deep root hairs: seamless linear gradient along spline
        const a1 = Math.max(p1Plus, p1Minus);
        const a2 = Math.max(p2Plus, p2Minus);
        if (a1 > 0.015 || a2 > 0.015) {
          const gradT = ctx.createLinearGradient(s.x1, s.y1, s.x2, s.y2);
          gradT.addColorStop(0, `rgba(${inkRGB},${a1.toFixed(3)})`);
          gradT.addColorStop(1, `rgba(${inkRGB},${a2.toFixed(3)})`);
          ctx.strokeStyle = gradT;
          ctx.lineWidth = Math.max(0.45, s.rMid * (0.92 + smoothstep(0, 1.1, eNorm) * 0.58) * speedTaper);
          ctx.beginPath();
          ctx.moveTo(s.x1, s.y1);
          ctx.quadraticCurveTo(s.cx, s.cy, s.x2, s.y2);
          ctx.stroke();
        }
      }

      // Continuous smoothstep micro-cross-hatching & directional fibers (never popping on/off)
      if (eNorm > 0.06 && s.rMid >= 1.7) {
        const distMid = Math.sqrt(centerDistSq) || 1;
        const ldx = cdx / distMid;
        const ldy = cdy / distMid;
        // Continuous directional bias toward the lamp [-1, 1]
        const lightBias = clamp(s.nmx * ldx + s.nmy * ldy, -1, 1);

        const hTotal = s.hatchOffsets.length;
        for (let h = 0; h < hTotal; h++) {
          const thresh = (h / hTotal) * 0.58 + 0.05;
          const w = smoothstep(thresh, thresh + 0.32, eNorm);
          if (w <= 0.01) continue;

          const tStart = s.hatchStarts[h];
          const tEnd = s.hatchEnds[h];
          const biasedRatio = lerp(s.hatchOffsets[h] * 0.58, lightBias * 0.80, 0.42 + w * 0.24);
          const off1 = biasedRatio * lerp(s.r1, s.r2, tStart);
          const off2 = biasedRatio * lerp(s.r1, s.r2, tEnd);

          const nStartX = lerp(s.n1x, s.n2x, tStart);
          const nStartY = lerp(s.n1y, s.n2y, tStart);
          const nEndX = lerp(s.n1x, s.n2x, tEnd);
          const nEndY = lerp(s.n1y, s.n2y, tEnd);

          const hx1 = lerp(s.x1, s.x2, tStart) + nStartX * off1;
          const hy1 = lerp(s.y1, s.y2, tStart) + nStartY * off1;
          const hx2 = lerp(s.x1, s.x2, tEnd) + nEndX * off2;
          const hy2 = lerp(s.y1, s.y2, tEnd) + nEndY * off2;

          const hAlpha = clamp(w * (0.16 + Math.abs(lightBias) * 0.28), 0.01, 0.52);
          ctx.strokeStyle = `rgba(${inkRGB},${hAlpha.toFixed(3)})`;
          ctx.lineWidth = (0.48 + w * 0.36) * speedTaper;
          ctx.beginPath();
          ctx.moveTo(hx1, hy1);
          ctx.lineTo(hx2, hy2);
          ctx.stroke();
        }

        // Fine stipple micro-fibers concentrating softly toward light direction
        if (eNorm > 0.16 && s.rMid >= 2.5) {
          const fTotal = s.fiberT.length;
          for (let k = 0; k < fTotal; k++) {
            const thresh = 0.14 + (k / fTotal) * 0.56;
            const fw = smoothstep(thresh, thresh + 0.30, eNorm);
            if (fw <= 0.01) continue;

            const t = s.fiberT[k];
            const rHere = lerp(s.r1, s.r2, t);
            const nx = lerp(s.n1x, s.n2x, t);
            const ny = lerp(s.n1y, s.n2y, t);
            const radialPush = (lightBias * 0.58 + s.fiberSpread[k] * 0.26) * rHere;
            const bx = lerp(s.x1, s.x2, t) + nx * radialPush;
            const by = lerp(s.y1, s.y2, t) + ny * radialPush;
            const flen = s.fiberLen[k] * (0.65 + fw * 0.55);
            const fdx = (s.tx * 0.62 + ldx * 0.38) * flen;
            const fdy = (s.ty * 0.62 + ldy * 0.38) * flen;

            ctx.strokeStyle = `rgba(${inkRGB},${clamp(fw * 0.42, 0.01, 0.54).toFixed(3)})`;
            ctx.lineWidth = 0.54;
            ctx.beginPath();
            ctx.moveTo(bx, by);
            ctx.lineTo(bx + fdx, by + fdy);
            ctx.stroke();
          }
        }
      }
    }

    // Pass 5: Whisper-fine chalk canopy specks
    if (smoothScrollY < viewHeight * 1.25) {
      for (let i = 0; i < canopySpecks.length; i++) {
        const sp = canopySpecks[i];
        const driftX = staticSnap ? 0 : Math.sin(tSec * sp.speed + sp.phase) * sp.amp;
        const driftY = staticSnap ? 0 : Math.cos(tSec * 0.8 * sp.speed + sp.phase) * (sp.amp * 0.6);
        const px = sp.bx + driftX;
        const py = sp.by + driftY;
        const d2 = (docLx - px) * (docLx - px) + (docLy - py) * (docLy - py);
        if (d2 > maxRangeSq && staticSnap === false) {
          ctx.fillStyle = `rgba(${inkRGB},0.045)`;
          ctx.beginPath();
          ctx.arc(px, py, sp.size * 0.72, 0, Math.PI * 2);
          ctx.fill();
          continue;
        }
        const invSq = (power * r0Sq * 0.55) / (r0Sq * 0.55 + d2 + lz * lz + softSq);
        const a = clamp(0.045 + invSq * 0.48, 0.04, 0.66);
        ctx.fillStyle = `rgba(${inkRGB},${a.toFixed(3)})`;
        ctx.beginPath();
        ctx.arc(px, py, sp.size * (0.72 + Math.min(invSq, 1.2) * 0.30), 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Pass 6: Ambient Tyndall micro-dust motes near the lamp
    for (let i = 0; i < dustMotes.length; i++) {
      const m = dustMotes[i];
      if (!staticSnap) {
        m.x += m.vx * dt;
        m.y += m.vy * dt;
        if (m.x < 0) m.x += docWidth;
        else if (m.x > docWidth) m.x -= docWidth;
        if (m.y < 0) m.y += docHeight;
        else if (m.y > docHeight) m.y -= docHeight;
      }
      if (m.y < vpTop || m.y > vpBot) continue;

      const d2 = (docLx - m.x) * (docLx - m.x) + (docLy - m.y) * (docLy - m.y);
      if (d2 > maxRangeSq * 0.55) continue;
      const invSq = (power * r0Sq * 0.42) / (r0Sq * 0.42 + d2 + lz * lz + softSq);
      if (invSq < 0.08) continue;

      const a = clamp(invSq * m.alpha * 0.50, 0, 0.64);
      ctx.fillStyle = `rgba(${inkRGB},${a.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(m.x, m.y, m.size, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();

    // Pass 7: Restrained pinpoint Tyndall core hint at suspended lamp position
    if (!staticSnap) {
      const coreR = 26 + clamp((lamp.z - 50) * 0.18, 0, 18);
      const coreGrad = ctx.createRadialGradient(lamp.x, lamp.y, 0, lamp.x, lamp.y, coreR);
      coreGrad.addColorStop(0, `rgba(${inkRGB},${clamp(0.14 * power, 0.05, 0.22).toFixed(3)})`);
      coreGrad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = coreGrad;
      ctx.beginPath();
      ctx.arc(lamp.x, lamp.y, coreR, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  function loop(now) {
    if (!isRunning) return;
    renderFrame(now, false);
    rafId = global.requestAnimationFrame(loop);
  }

  function startLoop() {
    if (isReducedMotion || (typeof document !== 'undefined' && document.hidden)) return;
    if (isRunning) return;
    isRunning = true;
    lastFrameTime = global.performance ? global.performance.now() : Date.now();
    rafId = global.requestAnimationFrame(loop);
  }

  function stopLoop() {
    isRunning = false;
    if (rafId && global.cancelAnimationFrame) {
      global.cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function resizeAndRebuild() {
    if (!canvas || !ctx || typeof document === 'undefined') return;
    viewWidth = Math.max(global.innerWidth || 1280, 320);
    viewHeight = Math.max(global.innerHeight || 800, 360);
    dpr = Math.min(global.devicePixelRatio || 1, 2);

    canvas.width = Math.round(viewWidth * dpr);
    canvas.height = Math.round(viewHeight * dpr);
    canvas.style.width = `${viewWidth}px`;
    canvas.style.height = `${viewHeight}px`;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const measuredDocH = Math.max(
      document.documentElement ? document.documentElement.scrollHeight : 0,
      document.body ? document.body.scrollHeight : 0,
      Math.round(viewHeight * 2.1)
    );

    buildWorldTreeGraph(viewWidth, measuredDocH, viewHeight, config.seed);
    rebuildRestingTreeCache();

    if (isReducedMotion) {
      renderFrame(global.performance ? global.performance.now() : Date.now(), true);
    }
  }

  function regrowTree(customSeed) {
    config.seed = customSeed !== undefined
      ? (customSeed >>> 0)
      : ((Math.floor(Math.random() * 9999999) + 1) >>> 0);
    resizeAndRebuild();
    if (!isReducedMotion && !isRunning) startLoop();
    return config.seed;
  }

  /* ==========================================================================
     6. OPTIONAL ?tuner=1 LIGHT & INK DRAWER (HIDDEN BY DEFAULT)
     ========================================================================== */
  function mountTunerIfRequested() {
    if (typeof document === 'undefined' || !global.location) return;
    let showTuner = false;
    try {
      const params = new URLSearchParams(global.location.search || '');
      showTuner = params.get('tuner') === '1';
    } catch (_) {}
    if (!showTuner || document.getElementById('podhaWorldTreeTuner')) return;

    const root = document.createElement('aside');
    root.id = 'podhaWorldTreeTuner';
    root.className = 'wt-tuner-root';
    root.setAttribute('aria-label', 'World Tree Light and Ink Tuner');

    const panel = document.createElement('div');
    panel.className = 'wt-tuner-panel';

    const header = document.createElement('div');
    header.className = 'wt-tuner-header';
    const title = document.createElement('span');
    title.className = 'wt-tuner-title';
    title.textContent = 'Light & Ink Lab';
    const collapseBtn = document.createElement('button');
    collapseBtn.type = 'button';
    collapseBtn.className = 'wt-tuner-close';
    collapseBtn.setAttribute('aria-label', 'Collapse Light and Ink Lab');
    collapseBtn.textContent = '×';
    header.appendChild(title);
    header.appendChild(collapseBtn);
    panel.appendChild(header);

    function addSlider(label, key, min, max, step, unit, onAfterChange) {
      const row = document.createElement('div');
      row.className = 'wt-tuner-row';
      const top = document.createElement('div');
      top.className = 'wt-tuner-label-row';
      const lbl = document.createElement('span');
      lbl.textContent = label;
      const val = document.createElement('span');
      val.className = 'wt-tuner-val';
      const fmt = (v) => (step >= 1 ? `${Math.round(v)}${unit}` : `${Number(v).toFixed(2)}${unit}`);
      val.textContent = fmt(config[key]);
      top.appendChild(lbl);
      top.appendChild(val);

      const input = document.createElement('input');
      input.type = 'range';
      input.className = 'wt-tuner-slider';
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      input.value = String(config[key]);
      input.addEventListener('input', () => {
        config[key] = Number(input.value);
        val.textContent = fmt(config[key]);
        if (onAfterChange) onAfterChange();
        if (isReducedMotion) renderFrame(Date.now(), true);
      });

      row.appendChild(top);
      row.appendChild(input);
      panel.appendChild(row);
    }

    addSlider('Lamp Power', 'lampPower', 0.45, 2.30, 0.05, '');
    addSlider('Light Height (Z)', 'lightHeightZ', 22, 185, 2, ' px');
    addSlider('Softness / Penumbra', 'softness', 0.50, 2.00, 0.05, '');
    addSlider('Ink Density', 'inkDensity', 0.40, 1.90, 0.05, '');
    addSlider('Diffusion Flow', 'diffusionFlow', 0.00, 1.60, 0.05, '');
    addSlider('Trail Persistence', 'trailSeconds', 0.6, 6.0, 0.2, ' s');

    // Ink Tint selector
    const tintRow = document.createElement('div');
    tintRow.className = 'wt-tuner-row';
    const tintLbl = document.createElement('div');
    tintLbl.className = 'wt-tuner-label-row';
    const tSpan = document.createElement('span');
    tSpan.textContent = 'Ink Tint';
    tintLbl.appendChild(tSpan);
    const tintGroup = document.createElement('div');
    tintGroup.className = 'wt-tuner-tints';

    Object.keys(INK_TINTS).forEach(k => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'wt-tuner-tint-btn' + (config.tintKey === k ? ' is-active' : '');
      btn.textContent = INK_TINTS[k].label.split(' ')[1] || INK_TINTS[k].label;
      btn.addEventListener('click', () => {
        config.tintKey = k;
        tintGroup.querySelectorAll('.wt-tuner-tint-btn').forEach(b => b.classList.remove('is-active'));
        btn.classList.add('is-active');
        rebuildRestingTreeCache();
        if (isReducedMotion) renderFrame(Date.now(), true);
      });
      tintGroup.appendChild(btn);
    });
    tintRow.appendChild(tintLbl);
    tintRow.appendChild(tintGroup);
    panel.appendChild(tintRow);

    // Occlusion rays toggle
    const occRow = document.createElement('div');
    occRow.className = 'wt-tuner-switch-row';
    const occLbl = document.createElement('span');
    occLbl.textContent = 'Occlusion Rays';
    const occBtn = document.createElement('button');
    occBtn.type = 'button';
    occBtn.className = 'wt-tuner-switch';
    occBtn.setAttribute('role', 'switch');
    occBtn.setAttribute('aria-checked', String(config.occlusionRays));
    occBtn.addEventListener('click', () => {
      config.occlusionRays = !config.occlusionRays;
      occBtn.setAttribute('aria-checked', String(config.occlusionRays));
      if (isReducedMotion) renderFrame(Date.now(), true);
    });
    occRow.appendChild(occLbl);
    occRow.appendChild(occBtn);
    panel.appendChild(occRow);

    // Re-grow button
    const regrowBtn = document.createElement('button');
    regrowBtn.type = 'button';
    regrowBtn.className = 'wt-tuner-regrow';
    regrowBtn.textContent = 'Re-grow Tree';
    regrowBtn.addEventListener('click', () => {
      const nextSeed = regrowTree();
      if (global.PodhaCore && typeof global.PodhaCore.showToast === 'function') {
        global.PodhaCore.showToast(`Re-grew World Tree (seed #${nextSeed})`);
      }
    });
    panel.appendChild(regrowBtn);

    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'wt-tuner-trigger';
    trigger.textContent = 'Light & Ink';

    let open = true;
    const syncOpen = () => {
      panel.classList.toggle('is-collapsed', !open);
      trigger.setAttribute('aria-expanded', String(open));
    };
    collapseBtn.addEventListener('click', () => { open = false; syncOpen(); });
    trigger.addEventListener('click', () => { open = !open; syncOpen(); });
    syncOpen();

    root.appendChild(panel);
    root.appendChild(trigger);
    document.body.appendChild(root);
  }

  /* ==========================================================================
     7. BOOTSTRAP & DOM LIFECYCLE
     ========================================================================== */
  function ensureBackdropElements() {
    if (typeof document === 'undefined' || !document.body) return null;

    let c = document.getElementById('worldTreeCanvas');
    if (!c) {
      c = document.createElement('canvas');
      c.id = 'worldTreeCanvas';
      c.setAttribute('aria-hidden', 'true');
      document.body.insertBefore(c, document.body.firstChild);
    }

    if (!document.getElementById('paperGrainOverlay')) {
      const grain = document.createElement('div');
      grain.id = 'paperGrainOverlay';
      grain.setAttribute('aria-hidden', 'true');
      c.insertAdjacentElement('afterend', grain);
    }

    if (!document.querySelector('.paper-vignette')) {
      const vig = document.createElement('div');
      vig.className = 'paper-vignette';
      vig.setAttribute('aria-hidden', 'true');
      c.insertAdjacentElement('afterend', vig);
    }

    return c;
  }

  function init() {
    if (typeof document === 'undefined' || !document.body) return;
    if (canvas) return; // Already initialized

    canvas = ensureBackdropElements();
    if (!canvas || typeof canvas.getContext !== 'function') return;
    ctx = canvas.getContext('2d', { alpha: true });
    if (!ctx) return;

    buildPaperPattern();
    const grainOverlay = document.getElementById('paperGrainOverlay');
    if (grainOverlay && paperPatternCanvas) {
      try {
        grainOverlay.style.backgroundImage = `url(${paperPatternCanvas.toDataURL('image/png')})`;
      } catch (_) {}
    }

    lamp.x = (global.innerWidth || 1280) * 0.58;
    lamp.y = (global.innerHeight || 800) * 0.38;
    lamp.targetX = lamp.x;
    lamp.targetY = lamp.y;
    smoothScrollY = global.scrollY || global.pageYOffset || 0;

    if (global.matchMedia) {
      reducedMotionQuery = global.matchMedia('(prefers-reduced-motion: reduce)');
      isReducedMotion = Boolean(reducedMotionQuery.matches);
      const onMotionChange = (ev) => {
        isReducedMotion = Boolean(ev.matches);
        if (isReducedMotion) {
          stopLoop();
          renderFrame(Date.now(), true);
        } else {
          startLoop();
        }
      };
      if (typeof reducedMotionQuery.addEventListener === 'function') {
        reducedMotionQuery.addEventListener('change', onMotionChange);
      }
    }

    resizeAndRebuild();
    mountTunerIfRequested();

    global.addEventListener('pointermove', (e) => {
      lamp.pointerActive = true;
      lamp.targetX = e.clientX;
      lamp.targetY = e.clientY;
      lamp.lastPointerTime = global.performance ? global.performance.now() : Date.now();
    }, { passive: true });

    global.addEventListener('touchstart', (e) => {
      if (!e.touches || !e.touches.length) return;
      lamp.pointerActive = true;
      lamp.targetX = e.touches[0].clientX;
      lamp.targetY = e.touches[0].clientY;
      lamp.lastPointerTime = global.performance ? global.performance.now() : Date.now();
    }, { passive: true });

    global.addEventListener('touchmove', (e) => {
      if (!e.touches || !e.touches.length) return;
      lamp.pointerActive = true;
      lamp.targetX = e.touches[0].clientX;
      lamp.targetY = e.touches[0].clientY;
      lamp.lastPointerTime = global.performance ? global.performance.now() : Date.now();
    }, { passive: true });

    let resizeTimer = null;
    global.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(resizeAndRebuild, 140);
    }, { passive: true });

    global.addEventListener('scroll', () => {
      if (isReducedMotion) {
        renderFrame(Date.now(), true);
      }
    }, { passive: true });

    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        stopLoop();
      } else if (!isReducedMotion) {
        startLoop();
      }
    });

    if (!isReducedMotion) {
      startLoop();
    }
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', init);
    } else {
      init();
    }
  }

  const PodhaWorldTree = {
    config,
    INK_TINTS,
    init,
    regrowTree,
    stepCriticallyDamped1D,
    evaluateVertexRimLighting,
    buildWorldTreeGraph,
    getGraphStats: () => ({
      segments: segments.length,
      occluders: occluders.length,
      canopySpecks: canopySpecks.length,
      dustMotes: dustMotes.length
    })
  };

  global.PodhaWorldTree = PodhaWorldTree;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = PodhaWorldTree;
  }
})(typeof window !== 'undefined' ? window : globalThis);
