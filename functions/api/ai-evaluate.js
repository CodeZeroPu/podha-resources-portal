/**
 * Cloudflare Pages Function: GET, POST & DELETE /api/ai-evaluate
 * Signed-in-exclusive CISCE Class X Handwritten Answer Script Evaluator & Test Analytics
 *
 * Security, Privacy & Quota Invariants:
 *  1. Strict Auth Gate: Requires server-verified Supabase Bearer JWT (/auth/v1/user).
 *  2. Zero Raw Image Storage: Handwritten images are evaluated in memory and NEVER persisted
 *     to Supabase or logged; only the compact structured JSON evaluation report is saved.
 *  3. Validate BEFORE Quota Consumption: MIME types, image counts (1..12 script pages, 0..4 ref pages),
 *     question-paper presence, and 5.5 MB combined base64 limit are checked BEFORE consume_ai_eval_quota.
 *  4. Quota + Starter Pack Routing:
 *     - Free daily pool: 2 checks / user / day (midnight IST), 150 / day global free pool, 30s cooldown.
 *     - Paid credit fallback: decrements user_ai_credits.eval_credits, routes to GEMINI_PAID_API_KEY
 *       (falling back to GEMINI_API_KEY), and auto-refunds via refund_ai_credit if Gemini fails.
 *  5. Gemini Multimodal Config: generationConfig sends ONLY { responseMimeType: 'application/json', maxOutputTokens: 5120 }
 *     (zero temperature, topP, topK, or candidateCount) across ordered model fallbacks on 404/503.
 */

import {
  jsonResponse,
  sanitizeErrorMessage
} from '../_shared.js';
import {
  extractBearerToken,
  extractJsonFromModelText,
  fetchUserAiWallet,
  finalizePaidAiCredit,
  refundPaidAiCredit,
  resolveGeminiModelChain,
  resolveSupabaseBackendConfig,
  verifySupabaseUser
} from './ai-paper.js';

export const DAILY_EVAL_LIMIT = 2;
export const GLOBAL_EVAL_LIMIT = 150;
export const EVAL_COOLDOWN_SECONDS = 30;
export const EVAL_MAX_OUTPUT_TOKENS = 5120;

export const MAX_SCRIPT_IMAGES = 12;
export const MAX_REF_IMAGES = 4;
export const MAX_TEXT_SOURCE_CHARS = 24000;
export const MAX_COMBINED_BASE64_BYTES = Math.floor(5.5 * 1024 * 1024); // 5.5 MB combined base64 limit
export const MAX_EVAL_REQUEST_BODY_CHARS = Math.floor(7.5 * 1024 * 1024);

export const ALLOWED_IMAGE_MIME_TYPES = Object.freeze([
  'image/jpeg',
  'image/png',
  'image/webp'
]);

export const MISTAKE_TYPES = Object.freeze([
  'conceptual_gap',
  'missing_keywords',
  'calculation_formula',
  'units_diagram',
  'misread_question',
  'incomplete_step'
]);

export const MISTAKE_TYPE_LABELS = Object.freeze({
  conceptual_gap: 'Conceptual Gap',
  missing_keywords: 'Missing CISCE Keywords',
  calculation_formula: 'Calculation / Formula',
  units_diagram: 'Units / Diagram',
  misread_question: 'Misread Question',
  incomplete_step: 'Incomplete Steps'
});

const SIGN_IN_REQUIRED_EVAL_ERROR = 'Sign in required to use the CISCE Script Evaluator.';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64_CLEAN_RE = /^[A-Za-z0-9+/]+={0,2}$/;

function cleanText(value, maxLen = 500) {
  return String(value || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function cleanSingleLine(value, maxLen = 200) {
  return cleanText(value, maxLen).replace(/\s+/g, ' ');
}

function roundTo1(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10) / 10;
}

function roundTo2(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function parseAndValidateImageArray(rawArr, label, minCount, maxCount) {
  if (rawArr === undefined || rawArr === null) {
    if (minCount > 0) {
      return { ok: false, error: `Please upload at least ${minCount} ${label} page.` };
    }
    return { ok: true, images: [], base64Chars: 0 };
  }

  if (!Array.isArray(rawArr)) {
    return { ok: false, error: `${label} must be an array of images.` };
  }
  if (rawArr.length < minCount) {
    return { ok: false, error: `Please upload at least ${minCount} ${label} page.` };
  }
  if (rawArr.length > maxCount) {
    return { ok: false, error: `Maximum ${maxCount} pages allowed for ${label}.` };
  }

  const images = [];
  let totalChars = 0;

  for (let i = 0; i < rawArr.length; i++) {
    const item = rawArr[i];
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { ok: false, error: `${label} page ${i + 1} is malformed.` };
    }

    const mimeType = String(item.mimeType || '').trim().toLowerCase();
    if (!ALLOWED_IMAGE_MIME_TYPES.includes(mimeType)) {
      return {
        ok: false,
        error: `${label} page ${i + 1} has unsupported MIME type "${mimeType || 'unknown'}". Use JPEG, PNG, or WebP.`
      };
    }

    let rawB64 = typeof item.data === 'string' ? item.data.trim() : '';
    const prefixMatch = rawB64.match(/^data:image\/[a-z0-9.+-]+;base64,(.*)$/i);
    if (prefixMatch) {
      rawB64 = prefixMatch[1].trim();
    }
    rawB64 = rawB64.replace(/\s+/g, '');

    if (rawB64.length < 32 || !BASE64_CLEAN_RE.test(rawB64)) {
      return { ok: false, error: `${label} page ${i + 1} contains invalid base64 image data.` };
    }

    totalChars += rawB64.length;
    images.push({ mimeType, data: rawB64 });
  }

  return { ok: true, images, base64Chars: totalChars };
}

export function validateAiEvaluateRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }

  const subject = cleanSingleLine(body.subject, 80);
  if (subject.length < 2) {
    return { ok: false, error: 'Please select a valid ICSE subject.' };
  }

  const paperTitle = cleanSingleLine(body.paperTitle || '', 220);

  let sourcePaperId = null;
  if (body.sourcePaperId !== undefined && body.sourcePaperId !== null && String(body.sourcePaperId).trim() !== '') {
    const candidateId = String(body.sourcePaperId).trim();
    if (!UUID_RE.test(candidateId)) {
      return { ok: false, error: 'Invalid sourcePaperId format.' };
    }
    sourcePaperId = candidateId;
  }

  const rawQpText = typeof body.questionPaperText === 'string' ? body.questionPaperText.trim() : '';
  if (rawQpText.length > MAX_TEXT_SOURCE_CHARS) {
    return { ok: false, error: `Question paper text exceeds ${MAX_TEXT_SOURCE_CHARS} characters.` };
  }
  const questionPaperText = cleanText(rawQpText, MAX_TEXT_SOURCE_CHARS);

  const rawKeyText = typeof body.answerKeyText === 'string' ? body.answerKeyText.trim() : '';
  if (rawKeyText.length > MAX_TEXT_SOURCE_CHARS) {
    return { ok: false, error: `Answer key text exceeds ${MAX_TEXT_SOURCE_CHARS} characters.` };
  }
  const answerKeyText = cleanText(rawKeyText, MAX_TEXT_SOURCE_CHARS);

  const qpImgs = parseAndValidateImageArray(body.questionPaperImages, 'question paper', 0, MAX_REF_IMAGES);
  if (!qpImgs.ok) return qpImgs;

  const keyImgs = parseAndValidateImageArray(body.answerKeyImages, 'answer key', 0, MAX_REF_IMAGES);
  if (!keyImgs.ok) return keyImgs;

  const scriptImgs = parseAndValidateImageArray(body.answerScriptImages, 'handwritten answer script', 1, MAX_SCRIPT_IMAGES);
  if (!scriptImgs.ok) return scriptImgs;

  const hasQuestionSource = Boolean(
    sourcePaperId ||
    questionPaperText.length > 0 ||
    qpImgs.images.length > 0
  );
  if (!hasQuestionSource) {
    return {
      ok: false,
      error: 'Provide a question paper (choose from My PoDha Papers, or upload a question paper PDF/photo).'
    };
  }

  const combinedBase64Chars = qpImgs.base64Chars + keyImgs.base64Chars + scriptImgs.base64Chars;
  if (combinedBase64Chars > MAX_COMBINED_BASE64_BYTES) {
    return {
      ok: false,
      error: 'Combined uploaded images exceed the 5.5 MB limit. Remove extra pages or re-compress photos.'
    };
  }

  return {
    ok: true,
    value: {
      subject,
      paperTitle,
      sourcePaperId,
      questionPaperText,
      questionPaperImages: qpImgs.images,
      answerKeyText,
      answerKeyImages: keyImgs.images,
      answerScriptImages: scriptImgs.images,
      combinedBase64Chars
    }
  };
}

export function normalizeEvalQuotaPayload(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const limit = Number.isFinite(Number(src.limit)) && Number(src.limit) > 0
    ? Math.floor(Number(src.limit))
    : DAILY_EVAL_LIMIT;
  const used = Number.isFinite(Number(src.used)) && Number(src.used) >= 0
    ? Math.floor(Number(src.used))
    : 0;
  const remaining = Number.isFinite(Number(src.remaining)) && Number(src.remaining) >= 0
    ? Math.floor(Number(src.remaining))
    : Math.max(0, limit - used);

  const globalLimit = Number.isFinite(Number(src.globalLimit)) && Number(src.globalLimit) > 0
    ? Math.floor(Number(src.globalLimit))
    : GLOBAL_EVAL_LIMIT;
  const globalUsed = Number.isFinite(Number(src.globalUsed)) && Number(src.globalUsed) >= 0
    ? Math.floor(Number(src.globalUsed))
    : 0;
  const globalExhausted = typeof src.globalExhausted === 'boolean'
    ? src.globalExhausted
    : globalUsed >= globalLimit;

  const cooldownSeconds = Number.isFinite(Number(src.cooldownSeconds)) && Number(src.cooldownSeconds) >= 0
    ? Math.floor(Number(src.cooldownSeconds))
    : EVAL_COOLDOWN_SECONDS;
  const retryAfterSeconds = Number.isFinite(Number(src.retryAfterSeconds)) && Number(src.retryAfterSeconds) > 0
    ? Math.ceil(Number(src.retryAfterSeconds))
    : 0;

  const evalCredits = Number.isFinite(Number(src.evalCredits)) && Number(src.evalCredits) >= 0
    ? Math.floor(Number(src.evalCredits))
    : 0;
  const paperCredits = Number.isFinite(Number(src.paperCredits)) && Number(src.paperCredits) >= 0
    ? Math.floor(Number(src.paperCredits))
    : 0;

  const source = src.source === 'paid' || src.source === 'free' ? src.source : 'none';
  const reason = typeof src.reason === 'string' && src.reason.trim() ? src.reason.trim() : 'ok';
  const deductionId = typeof src.deductionId === 'string' && UUID_RE.test(src.deductionId)
    ? src.deductionId
    : null;

  const allowed = typeof src.allowed === 'boolean'
    ? src.allowed
    : (((remaining > 0 && !globalExhausted) || evalCredits > 0) && retryAfterSeconds === 0);

  return {
    allowed,
    source,
    reason,
    used,
    remaining,
    limit,
    globalUsed,
    globalLimit,
    globalExhausted,
    cooldownSeconds,
    retryAfterSeconds,
    evalCredits,
    paperCredits,
    deductionId,
    usageDate: typeof src.usageDate === 'string' ? src.usageDate : null
  };
}

export function buildEvalQuotaExceededMessage(quota) {
  if (quota.reason === 'cooldown' || quota.retryAfterSeconds > 0) {
    const secs = Math.max(1, quota.retryAfterSeconds || EVAL_COOLDOWN_SECONDS);
    return `Please wait ${secs}s before submitting another answer script (30-second cooldown).`;
  }
  if (quota.reason === 'global_cap' || quota.globalExhausted) {
    return "Today's free site-wide script-checking pool (150/day) is full — resets at midnight IST. Unlock the ₹47 Board Starter Pack for 10 instant checks!";
  }
  return `Daily limit of ${quota.limit} free script checks reached — resets at midnight IST. Unlock the ₹47 Board Starter Pack for 10 extra checks with no expiry!`;
}

function serializeSourcePaperForEvaluator(paperJson) {
  if (!paperJson || typeof paperJson !== 'object') return '';
  const lines = [
    `TITLE: ${paperJson.title || 'ICSE Practice Paper'}`,
    `SUBJECT: ${paperJson.subject || ''}`,
    `MAXIMUM MARKS: ${paperJson.maxMarks || ''}`,
    `CHAPTERS: ${Array.isArray(paperJson.chapters) ? paperJson.chapters.join(', ') : ''}`
  ];

  const sections = Array.isArray(paperJson.sections) ? paperJson.sections : [];
  for (const sec of sections) {
    if (!sec) continue;
    lines.push(`\n=== ${sec.name || 'Section'} (${sec.marks || ''} Marks) — ${sec.subtitle || ''} ===`);
    const questions = Array.isArray(sec.questions) ? sec.questions : [];
    for (const q of questions) {
      if (!q) continue;
      lines.push(`${q.number || 'Question'} [${q.marks || ''} Marks] ${q.stem ? `— ${q.stem}` : ''}`);
      const subparts = Array.isArray(q.subparts) ? q.subparts : [];
      for (const sp of subparts) {
        if (!sp) continue;
        lines.push(`  ${sp.label || ''} [${sp.marks || ''}m]: ${sp.prompt || ''}`);
        if (Array.isArray(sp.options) && sp.options.length > 0) {
          lines.push(`    Options: ${sp.options.join(' | ')}`);
        }
        if (sp.markingScheme) {
          lines.push(`    OFFICIAL CISCE MARKING SCHEME: ${sp.markingScheme}`);
        }
      }
    }
  }
  return lines.join('\n').slice(0, 36000);
}

export function buildCisceEvaluatorMultimodalParts(cleanInput, fetchedSourcePaper = null) {
  const effectiveTitle =
    cleanInput.paperTitle ||
    (fetchedSourcePaper && fetchedSourcePaper.title) ||
    `ICSE Class X ${cleanInput.subject} — Checked Script`;

  const promptLines = [
    'You are a Senior CISCE (ICSE Class X) Chief Examiner evaluating a student\'s handwritten answer script.',
    '',
    `SUBJECT: ${cleanInput.subject}`,
    `PAPER TITLE: ${effectiveTitle}`,
    `STUDENT SCRIPT PAGES ATTACHED: ${cleanInput.answerScriptImages.length}`,
    '',
    'STRICT CISCE EXAMINER MARKING RUBRIC:',
    '1. Grade EVERY attempted and unattempted required question strictly according to CISCE Class X step-marking conventions:',
    '   - Award partial step marks for correct formula, substitution, intermediate steps, ray/circuit labels, or Java logic even if final arithmetic slips.',
    '   - Deduct marks explicitly where mandatory CISCE keywords, SI units, chemical equation balancing/conditions, or diagram arrows are missing.',
    '   - Respect CISCE Section B choice rules (e.g., if the paper asks to attempt any 4 of 6 structured questions in Section B, count the best 4 attempted questions toward maxMarks).',
    '2. HONEST HANDWRITING READABILITY:',
    '   - Set "readabilityConfidence" to "high", "medium", or "low".',
    '   - If a specific word or line is genuinely illegible or cut off, state that honestly in "feedback" rather than hallucinating text.',
    '3. CRISP UNICODE NOTATION:',
    '   - Always use proper Unicode subscripts, superscripts, ions, and symbols (H₂O, H₂SO₄, NH₄⁺, Cu²⁺, SO₄²⁻, x², 10⁻³, °C, Ω, ×, →, ⇌) — never raw LaTeX backslashes.',
    '4. MISTAKE TAXONOMY (use ONLY these exact snake_case keys):',
    '   - "none" ( ONLY when full marks awarded on that question)',
    '   - "conceptual_gap"',
    '   - "missing_keywords"',
    '   - "calculation_formula"',
    '   - "units_diagram"',
    '   - "misread_question"',
    '   - "incomplete_step"',
    '',
    'OUTPUT FORMAT — Return ONLY a single valid JSON object matching this exact schema (no markdown fences):',
    '{',
    `  "paperTitle": ${JSON.stringify(effectiveTitle)},`,
    `  "subject": ${JSON.stringify(cleanInput.subject)},`,
    '  "maxMarks": 80,',
    '  "awardedMarks": 64.5,',
    '  "percentage": 80.6,',
    '  "readabilityConfidence": "high",',
    '  "examinerSummary": "2-3 concise sentences summarizing strengths and highest-yield fixes for ICSE Boards.",',
    '  "sectionBreakdown": {',
    '    "sectionA": { "awarded": 34, "max": 40, "percentage": 85, "notes": "Concise Section A performance note." },',
    '    "sectionB": { "awarded": 30.5, "max": 40, "percentage": 76.3, "notes": "Concise Section B performance note." }',
    '  },',
    '  "mistakeBreakdown": {',
    '    "conceptual_gap": 2,',
    '    "missing_keywords": 3,',
    '    "calculation_formula": 1,',
    '    "units_diagram": 1,',
    '    "misread_question": 0,',
    '    "incomplete_step": 1',
    '  },',
    '  "weakChapters": ["Current Electricity", "Calorimetry"],',
    '  "repeatedPatterns": ["Omitted SI units in final numerical answers", "Missed mandatory CISCE underline keywords in definitions"],',
    '  "questions": [',
    '    {',
    '      "questionNumber": "Q1 (iii)",',
    '      "section": "Section A",',
    '      "chapter": "Current Electricity",',
    '      "maxMarks": 2,',
    '      "awardedMarks": 1,',
    '      "status": "partial",',
    '      "mistakeType": "missing_keywords",',
    '      "studentAnswerSummary": "Brief summary of what the student wrote on the sheet.",',
    '      "feedback": "Specific CISCE examiner feedback explaining why marks were awarded or deducted.",',
    '      "missingKeywords": ["ohmic conductor", "constant temperature"],',
    '      "modelAnswerSnippet": "Crisp CISCE full-marks answer point."',
    '    }',
    '  ]',
    '}'
  ];

  if (fetchedSourcePaper) {
    promptLines.push(
      '',
      '=== OFFICIAL QUESTION PAPER & CISCE MARKING SCHEME (FROM PODHA PAPER STUDIO) ===',
      serializeSourcePaperForEvaluator(fetchedSourcePaper)
    );
  }

  if (cleanInput.questionPaperText) {
    promptLines.push(
      '',
      '=== EXTRACTED QUESTION PAPER TEXT ===',
      cleanInput.questionPaperText
    );
  }

  if (cleanInput.answerKeyText) {
    promptLines.push(
      '',
      '=== PROVIDED ANSWER KEY / MARKING SCHEME TEXT ===',
      cleanInput.answerKeyText
    );
  }

  const parts = [{ text: promptLines.join('\n') }];

  cleanInput.questionPaperImages.forEach((img, idx) => {
    parts.push({ text: `Question Paper Reference — Page ${idx + 1} of ${cleanInput.questionPaperImages.length}:` });
    parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
  });

  cleanInput.answerKeyImages.forEach((img, idx) => {
    parts.push({ text: `Official Answer Key / Marking Scheme — Page ${idx + 1} of ${cleanInput.answerKeyImages.length}:` });
    parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
  });

  cleanInput.answerScriptImages.forEach((img, idx) => {
    parts.push({ text: `Student Handwritten Answer Script — Page ${idx + 1} of ${cleanInput.answerScriptImages.length}:` });
    parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
  });

  return parts;
}

export function validateEvaluationSchema(rawEval, context = {}) {
  if (!rawEval || typeof rawEval !== 'object' || Array.isArray(rawEval)) {
    return { ok: false, error: 'Evaluation response is not a JSON object.' };
  }

  const subject = cleanSingleLine(rawEval.subject || context.fallbackSubject || 'ICSE Subject', 100);
  const paperTitle = cleanSingleLine(
    rawEval.paperTitle || context.fallbackTitle || `ICSE Class X ${subject} — Checked Script`,
    240
  );

  const maxMarks = roundTo2(rawEval.maxMarks);
  if (!Number.isFinite(maxMarks) || maxMarks <= 0 || maxMarks > 200) {
    return { ok: false, error: 'Evaluation has invalid maxMarks.' };
  }

  let awardedMarks = roundTo2(rawEval.awardedMarks);
  if (!Number.isFinite(awardedMarks) || awardedMarks < 0) {
    return { ok: false, error: 'Evaluation has invalid awardedMarks.' };
  }
  if (awardedMarks > maxMarks) {
    awardedMarks = maxMarks;
  }

  const computedPct = roundTo1(Math.min(100, Math.max(0, (awardedMarks / maxMarks) * 100)));
  const rawPct = Number(rawEval.percentage);
  const percentage = Number.isFinite(rawPct) && rawPct >= 0 && rawPct <= 100 && Math.abs(rawPct - computedPct) <= 2.5
    ? roundTo1(rawPct)
    : computedPct;

  const rawConf = cleanSingleLine(rawEval.readabilityConfidence || 'medium', 20).toLowerCase();
  const readabilityConfidence = ['high', 'medium', 'low'].includes(rawConf) ? rawConf : 'medium';

  const examinerSummary = cleanText(
    rawEval.examinerSummary || 'Script evaluated against CISCE Class X step-marking guidelines.',
    1200
  );

  if (!Array.isArray(rawEval.questions) || rawEval.questions.length === 0 || rawEval.questions.length > 80) {
    return { ok: false, error: 'Evaluation must contain a non-empty questions array.' };
  }

  const derivedMistakes = {
    conceptual_gap: 0,
    missing_keywords: 0,
    calculation_formula: 0,
    units_diagram: 0,
    misread_question: 0,
    incomplete_step: 0
  };

  const questions = [];
  for (let i = 0; i < rawEval.questions.length; i++) {
    const rq = rawEval.questions[i];
    if (!rq || typeof rq !== 'object' || Array.isArray(rq)) {
      return { ok: false, error: `Question entry ${i + 1} is invalid.` };
    }

    const qMax = roundTo2(rq.maxMarks);
    if (!Number.isFinite(qMax) || qMax <= 0 || qMax > 40) {
      return { ok: false, error: `Question ${i + 1} has invalid maxMarks.` };
    }

    let qAwarded = roundTo2(rq.awardedMarks);
    if (!Number.isFinite(qAwarded) || qAwarded < 0) qAwarded = 0;
    if (qAwarded > qMax) qAwarded = qMax;

    const rawStatus = cleanSingleLine(rq.status || '', 24).toLowerCase();
    let status = 'partial';
    if (qAwarded >= qMax) status = 'correct';
    else if (qAwarded <= 0) status = rawStatus === 'unattempted' ? 'unattempted' : 'incorrect';
    else if (['correct', 'partial', 'incorrect', 'unattempted'].includes(rawStatus)) status = rawStatus;

    const rawMistake = cleanSingleLine(rq.mistakeType || '', 40).toLowerCase();
    const mistakeType = qAwarded >= qMax
      ? 'none'
      : (MISTAKE_TYPES.includes(rawMistake) ? rawMistake : 'incomplete_step');

    if (mistakeType !== 'none' && derivedMistakes[mistakeType] !== undefined) {
      derivedMistakes[mistakeType] += 1;
    }

    const missingKeywords = Array.isArray(rq.missingKeywords)
      ? rq.missingKeywords
          .filter(k => typeof k === 'string')
          .map(k => cleanSingleLine(k, 80))
          .filter(Boolean)
          .slice(0, 8)
      : [];

    questions.push({
      questionNumber: cleanSingleLine(rq.questionNumber || `Q${i + 1}`, 40),
      section: cleanSingleLine(rq.section || 'Section A', 40),
      chapter: cleanSingleLine(rq.chapter || subject, 120),
      maxMarks: qMax,
      awardedMarks: qAwarded,
      status,
      mistakeType,
      studentAnswerSummary: cleanText(rq.studentAnswerSummary || 'Attempted on script.', 700),
      feedback: cleanText(rq.feedback || 'Evaluated per CISCE marking scheme.', 900),
      missingKeywords,
      modelAnswerSnippet: cleanText(rq.modelAnswerSnippet || '', 900)
    });
  }

  // Normalize sectionBreakdown
  const rawSec = rawEval.sectionBreakdown && typeof rawEval.sectionBreakdown === 'object'
    ? rawEval.sectionBreakdown
    : {};
  const normalizeSectionStat = (rawObj, defaultLabel) => {
    if (!rawObj || typeof rawObj !== 'object') {
      return { awarded: 0, max: 0, percentage: 0, notes: '' };
    }
    const sMax = Math.max(0, roundTo2(rawObj.max));
    const sAwarded = Math.min(sMax, Math.max(0, roundTo2(rawObj.awarded)));
    const sPct = sMax > 0 ? roundTo1((sAwarded / sMax) * 100) : 0;
    return {
      awarded: sAwarded,
      max: sMax,
      percentage: sPct,
      notes: cleanText(rawObj.notes || `${defaultLabel} checked.`, 400)
    };
  };

  const sectionBreakdown = {
    sectionA: normalizeSectionStat(rawSec.sectionA, 'Section A'),
    sectionB: normalizeSectionStat(rawSec.sectionB, 'Section B')
  };

  // Normalize mistakeBreakdown
  const rawMb = rawEval.mistakeBreakdown && typeof rawEval.mistakeBreakdown === 'object'
    ? rawEval.mistakeBreakdown
    : {};
  const mistakeBreakdown = {};
  for (const key of MISTAKE_TYPES) {
    const val = Number(rawMb[key]);
    mistakeBreakdown[key] = Number.isFinite(val) && val >= 0
      ? Math.floor(val)
      : derivedMistakes[key];
  }

  const weakChapters = Array.isArray(rawEval.weakChapters)
    ? Array.from(
        new Set(
          rawEval.weakChapters
            .filter(c => typeof c === 'string')
            .map(c => cleanSingleLine(c, 120))
            .filter(Boolean)
        )
      ).slice(0, 10)
    : [];

  const repeatedPatterns = Array.isArray(rawEval.repeatedPatterns)
    ? rawEval.repeatedPatterns
        .filter(p => typeof p === 'string')
        .map(p => cleanSingleLine(p, 240))
        .filter(Boolean)
        .slice(0, 8)
    : [];

  return {
    ok: true,
    evaluation: {
      paperTitle,
      subject,
      maxMarks,
      awardedMarks,
      percentage,
      readabilityConfidence,
      examinerSummary,
      sectionBreakdown,
      mistakeBreakdown,
      weakChapters,
      repeatedPatterns,
      questions
    }
  };
}

export function computeEvaluationAnalytics(evaluationsDesc = []) {
  const list = Array.isArray(evaluationsDesc) ? evaluationsDesc : [];
  const totalTests = list.length;
  if (totalTests === 0) {
    return {
      totalTests: 0,
      averagePercentage: 0,
      latestPercentage: null,
      improvementDelta: null,
      sectionTrend: [],
      repeatedMistakes: [],
      recurringWeakChapters: []
    };
  }

  // Sort chronological (oldest -> newest) for trend line & earliest-to-latest delta
  const chronological = [...list].sort((a, b) => {
    const ta = Date.parse(a.createdAt || a.created_at || '') || 0;
    const tb = Date.parse(b.createdAt || b.created_at || '') || 0;
    return ta - tb;
  });

  let sumPct = 0;
  const mistakeAgg = {};
  for (const key of MISTAKE_TYPES) {
    mistakeAgg[key] = { totalCount: 0, affectedTests: 0 };
  }
  const chapterFreq = new Map();

  const sectionTrend = chronological.map(item => {
    const overallPct = roundTo1(Number(item.percentage) || 0);
    sumPct += overallPct;

    const secAMax = Number(item.sectionAMax ?? item.section_a_max ?? 0);
    const secAAwarded = Number(item.sectionAAwarded ?? item.section_a_awarded ?? 0);
    const secBMax = Number(item.sectionBMax ?? item.section_b_max ?? 0);
    const secBAwarded = Number(item.sectionBAwarded ?? item.section_b_awarded ?? 0);

    const sectionAPct = secAMax > 0 ? roundTo1(Math.min(100, Math.max(0, (secAAwarded / secAMax) * 100))) : null;
    const sectionBPct = secBMax > 0 ? roundTo1(Math.min(100, Math.max(0, (secBAwarded / secBMax) * 100))) : null;

    const mc = (item.mistakeCounts || item.mistake_counts || (item.evaluation && item.evaluation.mistakeBreakdown)) || {};
    for (const key of MISTAKE_TYPES) {
      const c = Math.max(0, Math.floor(Number(mc[key]) || 0));
      if (c > 0) {
        mistakeAgg[key].totalCount += c;
        mistakeAgg[key].affectedTests += 1;
      }
    }

    const wc = Array.isArray(item.weakChapters)
      ? item.weakChapters
      : (Array.isArray(item.weak_chapters) ? item.weak_chapters : []);
    const seenInThisTest = new Set();
    for (const ch of wc) {
      const cleanCh = cleanSingleLine(ch, 120);
      if (!cleanCh) continue;
      const lower = cleanCh.toLowerCase();
      if (seenInThisTest.has(lower)) continue;
      seenInThisTest.add(lower);
      const prev = chapterFreq.get(lower);
      if (prev) {
        prev.count += 1;
      } else {
        chapterFreq.set(lower, { chapter: cleanCh, count: 1 });
      }
    }

    return {
      id: item.id,
      date: item.createdAt || item.created_at || null,
      paperTitle: item.paperTitle || item.paper_title || 'Practice Test',
      subject: item.subject || 'ICSE',
      overallPct,
      sectionAPct,
      sectionBPct
    };
  });

  const averagePercentage = roundTo1(sumPct / totalTests);
  const earliestPct = chronological[0] ? roundTo1(Number(chronological[0].percentage) || 0) : 0;
  const latestPct = chronological[chronological.length - 1]
    ? roundTo1(Number(chronological[chronological.length - 1].percentage) || 0)
    : 0;
  const improvementDelta = totalTests >= 2 ? roundTo1(latestPct - earliestPct) : null;

  const repeatedMistakes = MISTAKE_TYPES
    .map(type => ({
      type,
      label: MISTAKE_TYPE_LABELS[type] || type,
      totalCount: mistakeAgg[type].totalCount,
      affectedTests: mistakeAgg[type].affectedTests
    }))
    .filter(entry => entry.totalCount > 0)
    .sort((a, b) => b.totalCount - a.totalCount || b.affectedTests - a.affectedTests);

  const recurringWeakChapters = Array.from(chapterFreq.values())
    .sort((a, b) => b.count - a.count || a.chapter.localeCompare(b.chapter))
    .slice(0, 12);

  return {
    totalTests,
    averagePercentage,
    latestPercentage: latestPct,
    improvementDelta,
    sectionTrend,
    repeatedMistakes,
    recurringWeakChapters
  };
}

async function fetchReadOnlyEvalQuota(accessToken, sbConfig, fetchImpl) {
  try {
    const res = await fetchImpl(`${sbConfig.supabaseUrl}/rest/v1/rpc/get_ai_eval_quota`, {
      method: 'POST',
      headers: {
        apikey: sbConfig.supabaseAnonKey,
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        p_daily_limit: DAILY_EVAL_LIMIT,
        p_global_limit: GLOBAL_EVAL_LIMIT,
        p_cooldown_seconds: EVAL_COOLDOWN_SECONDS
      })
    });
    if (!res.ok) return normalizeEvalQuotaPayload(null);
    const data = await res.json().catch(() => null);
    return normalizeEvalQuotaPayload(data);
  } catch {
    return normalizeEvalQuotaPayload(null);
  }
}

async function consumeEvalQuotaOrCredit(accessToken, sbConfig, fetchImpl) {
  const res = await fetchImpl(`${sbConfig.supabaseUrl}/rest/v1/rpc/consume_ai_eval_quota`, {
    method: 'POST',
    headers: {
      apikey: sbConfig.supabaseAnonKey,
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({
      p_daily_limit: DAILY_EVAL_LIMIT,
      p_global_limit: GLOBAL_EVAL_LIMIT,
      p_cooldown_seconds: EVAL_COOLDOWN_SECONDS
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(sanitizeErrorMessage(errText || `Eval quota RPC returned HTTP ${res.status}`));
    err.statusCode = res.status;
    throw err;
  }

  const data = await res.json().catch(() => null);
  return normalizeEvalQuotaPayload(data);
}

async function fetchSourcePoDhaPaper(sourcePaperId, accessToken, sbConfig, fetchImpl) {
  const query = `id=eq.${encodeURIComponent(sourcePaperId)}&select=id,subject,chapters,marks,difficulty,paper_json&limit=1`;
  const res = await fetchImpl(`${sbConfig.supabaseUrl}/rest/v1/ai_generated_papers?${query}`, {
    method: 'GET',
    headers: {
      apikey: sbConfig.supabaseAnonKey,
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json'
    }
  });
  if (!res.ok) return null;
  const rows = await res.json().catch(() => []);
  if (!Array.isArray(rows) || !rows[0] || typeof rows[0].paper_json !== 'object') return null;
  return rows[0].paper_json;
}

async function fetchUserEvaluations(userId, subjectFilter, accessToken, sbConfig, fetchImpl) {
  let query =
    `user_id=eq.${encodeURIComponent(userId)}` +
    `&select=id,subject,paper_title,source_paper_id,max_marks,awarded_marks,percentage,section_a_awarded,section_a_max,section_b_awarded,section_b_max,weak_chapters,mistake_counts,evaluation_json,created_at` +
    `&order=created_at.desc&limit=30`;

  if (subjectFilter && subjectFilter.toLowerCase() !== 'all') {
    query += `&subject=eq.${encodeURIComponent(subjectFilter)}`;
  }

  const res = await fetchImpl(`${sbConfig.supabaseUrl}/rest/v1/ai_script_evaluations?${query}`, {
    method: 'GET',
    headers: {
      apikey: sbConfig.supabaseAnonKey,
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json'
    }
  });

  if (!res.ok) return [];
  const rows = await res.json().catch(() => []);
  if (!Array.isArray(rows)) return [];

  return rows
    .filter(r => r && typeof r === 'object' && typeof r.id === 'string')
    .map(r => ({
      id: r.id,
      subject: cleanSingleLine(r.subject || 'ICSE', 100),
      paperTitle: cleanSingleLine(r.paper_title || 'Practice Test', 240),
      sourcePaperId: typeof r.source_paper_id === 'string' ? r.source_paper_id : null,
      maxMarks: Number(r.max_marks) || 0,
      awardedMarks: Number(r.awarded_marks) || 0,
      percentage: Number(r.percentage) || 0,
      sectionAAwarded: r.section_a_awarded !== null && r.section_a_awarded !== undefined ? Number(r.section_a_awarded) : null,
      sectionAMax: r.section_a_max !== null && r.section_a_max !== undefined ? Number(r.section_a_max) : null,
      sectionBAwarded: r.section_b_awarded !== null && r.section_b_awarded !== undefined ? Number(r.section_b_awarded) : null,
      sectionBMax: r.section_b_max !== null && r.section_b_max !== undefined ? Number(r.section_b_max) : null,
      weakChapters: Array.isArray(r.weak_chapters) ? r.weak_chapters : [],
      mistakeCounts: r.mistake_counts && typeof r.mistake_counts === 'object' ? r.mistake_counts : {},
      evaluation: r.evaluation_json && typeof r.evaluation_json === 'object' ? r.evaluation_json : null,
      createdAt: typeof r.created_at === 'string' ? r.created_at : null
    }));
}

async function insertEvaluationRow(record, accessToken, sbConfig, fetchImpl) {
  const res = await fetchImpl(`${sbConfig.supabaseUrl}/rest/v1/ai_script_evaluations`, {
    method: 'POST',
    headers: {
      apikey: sbConfig.supabaseAnonKey,
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Prefer: 'return=representation'
    },
    body: JSON.stringify(record)
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(sanitizeErrorMessage(errText || `Failed to persist evaluation (HTTP ${res.status})`));
    err.statusCode = res.status;
    throw err;
  }

  const rows = await res.json().catch(() => []);
  return Array.isArray(rows) && rows[0] && typeof rows[0].id === 'string' ? rows[0].id : null;
}

export async function evaluateScriptWithGeminiFallback(cleanInput, fetchedSourcePaper, env = {}, fetchImpl = fetch, options = {}) {
  const usePaidKey = options && options.billingSource === 'paid';
  const apiKey = usePaidKey
    ? String((env && (env.GEMINI_PAID_API_KEY || env.GEMINI_API_KEY)) || '').trim()
    : String((env && env.GEMINI_API_KEY) || '').trim();

  if (!apiKey) {
    const err = new Error('AI script evaluation is not configured on this server.');
    err.code = 'MISSING_GEMINI_KEY';
    err.statusCode = 503;
    throw err;
  }

  const models = resolveGeminiModelChain(env);
  const parts = buildCisceEvaluatorMultimodalParts(cleanInput, fetchedSourcePaper);

  // CRITICAL: Send ONLY responseMimeType & maxOutputTokens: 5120 (NO temperature/topP/topK/candidateCount)
  const requestPayload = {
    contents: [
      {
        role: 'user',
        parts
      }
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      maxOutputTokens: EVAL_MAX_OUTPUT_TOKENS
    }
  };

  let lastStatus = 0;
  let lastReason = '';

  for (let idx = 0; idx < models.length; idx++) {
    const model = models[idx];
    const endpoint =
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent` +
      `?key=${encodeURIComponent(apiKey)}`;

    let res;
    try {
      res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json'
        },
        body: JSON.stringify(requestPayload)
      });
    } catch (netErr) {
      lastStatus = 503;
      lastReason = sanitizeErrorMessage((netErr && netErr.message) || 'Network error');
      if (idx < models.length - 1) continue;
      break;
    }

    if (res.status === 404 || res.status === 503) {
      lastStatus = res.status;
      lastReason = `Model ${model} unavailable (${res.status})`;
      if (idx < models.length - 1) continue;
      break;
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const err = new Error(
        sanitizeErrorMessage(`Gemini evaluation failed (${res.status})${errBody ? `: ${errBody.slice(0, 160)}` : ''}`)
      );
      err.code = 'GEMINI_UPSTREAM_ERROR';
      err.statusCode = res.status === 429 ? 503 : 502;
      throw err;
    }

    const data = await res.json().catch(() => null);
    const candParts =
      data &&
      Array.isArray(data.candidates) &&
      data.candidates[0] &&
      data.candidates[0].content &&
      Array.isArray(data.candidates[0].content.parts)
        ? data.candidates[0].content.parts
        : [];

    const combinedText = candParts
      .map(p => (p && typeof p.text === 'string' ? p.text : ''))
      .join('')
      .trim();

    const parsedJson = extractJsonFromModelText(combinedText);
    if (!parsedJson) {
      const err = new Error('AI evaluation output could not be parsed as JSON.');
      err.code = 'INVALID_AI_JSON';
      err.statusCode = 502;
      throw err;
    }

    const validated = validateEvaluationSchema(parsedJson, {
      fallbackSubject: cleanInput.subject,
      fallbackTitle: cleanInput.paperTitle || (fetchedSourcePaper && fetchedSourcePaper.title)
    });
    if (!validated.ok) {
      const err = new Error(`Evaluation failed schema validation: ${validated.error}`);
      err.code = 'INVALID_AI_SCHEMA';
      err.statusCode = 502;
      throw err;
    }

    return {
      evaluation: validated.evaluation,
      modelUsed: model
    };
  }

  const exhaustedErr = new Error(
    sanitizeErrorMessage(lastReason || `All Gemini fallback models failed (last status ${lastStatus || 503}).`)
  );
  exhaustedErr.code = 'GEMINI_MODELS_EXHAUSTED';
  exhaustedErr.statusCode = 503;
  throw exhaustedErr;
}

export async function handleAiEvaluateRequest(request, env = {}, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const method = String((request && request.method) || 'GET').toUpperCase();

  if (method !== 'GET' && method !== 'POST' && method !== 'DELETE') {
    return jsonResponse(
      { error: 'Method not allowed. Use GET, POST, or DELETE.' },
      405,
      { Allow: 'GET, POST, DELETE, OPTIONS' }
    );
  }

  // 1. Strict Bearer Token Gate
  const accessToken = extractBearerToken(request);
  if (!accessToken) {
    return jsonResponse({ error: SIGN_IN_REQUIRED_EVAL_ERROR }, 401);
  }

  const sbConfig = resolveSupabaseBackendConfig(env);
  if (!sbConfig) {
    return jsonResponse({ error: 'Supabase authentication is not configured on this host.' }, 503);
  }

  let verifiedUser = null;
  try {
    verifiedUser = await verifySupabaseUser(accessToken, sbConfig, fetchImpl);
  } catch {
    return jsonResponse({ error: 'Unable to reach authentication service. Please try again.' }, 502);
  }

  if (!verifiedUser) {
    return jsonResponse({ error: SIGN_IN_REQUIRED_EVAL_ERROR }, 401);
  }

  const reqUrl = new URL(request.url);

  // 2. GET /api/ai-evaluate -> { quota, wallet, evaluations, analytics }
  if (method === 'GET') {
    const subjectFilter = cleanSingleLine(reqUrl.searchParams.get('subject') || '', 80);
    try {
      const [quota, wallet, evaluations] = await Promise.all([
        fetchReadOnlyEvalQuota(accessToken, sbConfig, fetchImpl),
        fetchUserAiWallet(accessToken, sbConfig, fetchImpl),
        fetchUserEvaluations(verifiedUser.id, subjectFilter, accessToken, sbConfig, fetchImpl)
      ]);
      const enrichedQuota = {
        ...quota,
        evalCredits: wallet.evalCredits,
        paperCredits: wallet.paperCredits
      };
      const analytics = computeEvaluationAnalytics(evaluations);
      return jsonResponse({
        ok: true,
        quota: enrichedQuota,
        wallet,
        evaluations,
        analytics
      });
    } catch {
      return jsonResponse({ error: 'Failed to load script evaluations and analytics.' }, 502);
    }
  }

  // 3. DELETE /api/ai-evaluate?id=<uuid>
  if (method === 'DELETE') {
    const targetId = String(reqUrl.searchParams.get('id') || '').trim();
    if (!UUID_RE.test(targetId)) {
      return jsonResponse({ error: 'Missing or invalid evaluation id.' }, 400);
    }

    try {
      const delQuery = `id=eq.${encodeURIComponent(targetId)}&user_id=eq.${encodeURIComponent(verifiedUser.id)}`;
      const delRes = await fetchImpl(`${sbConfig.supabaseUrl}/rest/v1/ai_script_evaluations?${delQuery}`, {
        method: 'DELETE',
        headers: {
          apikey: sbConfig.supabaseAnonKey,
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json'
        }
      });
      if (!delRes.ok) {
        return jsonResponse({ error: 'Unable to delete evaluation record.' }, 502);
      }
      return jsonResponse({ ok: true, deletedId: targetId });
    } catch {
      return jsonResponse({ error: 'Failed to delete evaluation record.' }, 502);
    }
  }

  // 4. POST /api/ai-evaluate -> Validate payload strictly BEFORE consuming quota
  let rawText = '';
  try {
    rawText = await request.text();
  } catch {
    return jsonResponse({ error: 'Unable to read request body.' }, 400);
  }

  if (rawText.length > MAX_EVAL_REQUEST_BODY_CHARS) {
    return jsonResponse(
      { error: 'Combined image payload exceeds the 5.5 MB limit. Please compress or upload fewer pages.' },
      400
    );
  }

  let parsedBody = null;
  try {
    parsedBody = rawText ? JSON.parse(rawText) : null;
  } catch {
    return jsonResponse({ error: 'Invalid JSON payload.' }, 400);
  }

  const validation = validateAiEvaluateRequest(parsedBody);
  if (!validation.ok) {
    return jsonResponse({ error: validation.error }, 400);
  }

  const cleanInput = validation.value;

  // Fetch linked PoDha paper BEFORE consuming quota so missing IDs don't waste slots
  let fetchedSourcePaper = null;
  if (cleanInput.sourcePaperId) {
    try {
      fetchedSourcePaper = await fetchSourcePoDhaPaper(cleanInput.sourcePaperId, accessToken, sbConfig, fetchImpl);
    } catch {
      fetchedSourcePaper = null;
    }
    if (!fetchedSourcePaper && !cleanInput.questionPaperText && cleanInput.questionPaperImages.length === 0) {
      return jsonResponse(
        { error: 'Selected PoDha question paper could not be found. Please re-select or upload the question paper.' },
        400
      );
    }
  }

  if (!String((env && (env.GEMINI_API_KEY || env.GEMINI_PAID_API_KEY)) || '').trim()) {
    return jsonResponse(
      { error: 'AI script evaluation is not configured on this server yet.' },
      503
    );
  }

  // 5. Consume free daily quota or paid Starter Pack eval_credit atomically
  let quotaResult;
  try {
    quotaResult = await consumeEvalQuotaOrCredit(accessToken, sbConfig, fetchImpl);
  } catch {
    return jsonResponse(
      { error: 'Unable to verify script evaluator quota. Ensure supabase/ai_evaluator_and_credits.sql is applied.' },
      502
    );
  }

  if (!quotaResult.allowed) {
    const message = buildEvalQuotaExceededMessage(quotaResult);
    const extraHeaders = {};
    if (quotaResult.retryAfterSeconds > 0) {
      extraHeaders['Retry-After'] = String(quotaResult.retryAfterSeconds);
    }
    return jsonResponse(
      {
        error: message,
        reason: quotaResult.reason || 'quota_exceeded',
        retryAfterSeconds: quotaResult.retryAfterSeconds || 0,
        canBuyPack: quotaResult.reason !== 'cooldown' && !(quotaResult.retryAfterSeconds > 0),
        quota: quotaResult
      },
      429,
      extraHeaders
    );
  }

  const billingSource = quotaResult.source === 'paid' ? 'paid' : 'free';
  const deductionId = quotaResult.deductionId || null;

  // 6. Multimodal Gemini Evaluation + Auto Refund if Paid Credit Call Fails
  let evaluated;
  try {
    evaluated = await evaluateScriptWithGeminiFallback(
      cleanInput,
      fetchedSourcePaper,
      env,
      fetchImpl,
      { billingSource }
    );
  } catch (evalErr) {
    let creditRefunded = false;
    if (billingSource === 'paid' && deductionId) {
      creditRefunded = await refundPaidAiCredit(deductionId, accessToken, sbConfig, fetchImpl);
      if (creditRefunded) {
        quotaResult.evalCredits = (quotaResult.evalCredits || 0) + 1;
      }
    }
    const status = evalErr && Number.isInteger(evalErr.statusCode) ? evalErr.statusCode : 502;
    const safeError =
      evalErr && (evalErr.code === 'INVALID_AI_JSON' || evalErr.code === 'INVALID_AI_SCHEMA')
        ? 'The AI returned an incomplete evaluation report. Please try evaluating again.'
        : 'AI script evaluator is temporarily busy. Please try again in a moment.';
    return jsonResponse(
      {
        error: safeError,
        code: (evalErr && evalErr.code) || 'EVALUATION_FAILED',
        creditRefunded,
        quota: quotaResult
      },
      status
    );
  }

  if (billingSource === 'paid' && deductionId) {
    await finalizePaidAiCredit(deductionId, accessToken, sbConfig, fetchImpl);
  }

  const report = evaluated.evaluation;
  const secA = report.sectionBreakdown && report.sectionBreakdown.sectionA;
  const secB = report.sectionBreakdown && report.sectionBreakdown.sectionB;

  // 7. Persist ONLY the structured text JSON report (ZERO raw images / ZERO base64)
  let evaluationId = null;
  try {
    evaluationId = await insertEvaluationRow(
      {
        user_id: verifiedUser.id,
        subject: report.subject,
        paper_title: report.paperTitle,
        source_paper_id: cleanInput.sourcePaperId || null,
        max_marks: report.maxMarks,
        awarded_marks: report.awardedMarks,
        percentage: report.percentage,
        section_a_awarded: secA && secA.max > 0 ? secA.awarded : null,
        section_a_max: secA && secA.max > 0 ? secA.max : null,
        section_b_awarded: secB && secB.max > 0 ? secB.awarded : null,
        section_b_max: secB && secB.max > 0 ? secB.max : null,
        weak_chapters: report.weakChapters,
        mistake_counts: report.mistakeBreakdown,
        evaluation_json: report
      },
      accessToken,
      sbConfig,
      fetchImpl
    );
  } catch {
    evaluationId = null;
  }

  return jsonResponse({
    ok: true,
    evaluationId,
    evaluation: report,
    quota: quotaResult,
    billingSource,
    modelUsed: evaluated.modelUsed
  });
}

export async function onRequestGet(context) {
  return handleAiEvaluateRequest(context.request, context.env || {});
}

export async function onRequestPost(context) {
  return handleAiEvaluateRequest(context.request, context.env || {});
}

export async function onRequestDelete(context) {
  return handleAiEvaluateRequest(context.request, context.env || {});
}
