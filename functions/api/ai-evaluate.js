/**
 * Cloudflare Pages Function: GET, POST & DELETE /api/ai-evaluate
 * Signed-in-exclusive CISCE Class X Handwritten Answer Script Evaluator & Test Analytics
 *
 * Security, Accuracy, Completeness & Quota Invariants:
 *  1. Strict Auth Gate: Requires server-verified Supabase Bearer JWT (/auth/v1/user).
 *  2. Zero Raw Image Storage: Handwritten images are evaluated in memory and NEVER persisted
 *     to Supabase or logged; only the compact structured JSON evaluation report is saved.
 *  3. Validate BEFORE Quota Consumption: MIME types, image counts (1..16 script pages, 0..10 QP pages,
 *     0..8 answer key pages), question-paper presence, and 7.5 MB combined base64 limit are checked
 *     BEFORE consume_ai_eval_quota.
 *  4. Auto-Refund on BOTH Free & Paid Errors: Single-use deduction tokens ('eval_free' & 'eval')
 *     automatically restore free daily slots or Starter Pack credits whenever Gemini fails, truncates
 *     (finishReason === 'MAX_TOKENS'), or returns 422 (zero matching attempted answers), and finalize
 *     after successful persistence into ai_script_evaluations.
 *  5. Full 80-Mark Paper Completeness & Deterministic Reconciliation:
 *     - Hybrid prompt attaches BOTH extracted questionPaperText AND questionPaperImages (diagram PDFs)
 *     - Exhaustive coverage rule + pageCoverage receipt + subject auto-detection + Biology Q3+ Section B
 *     - generationConfig sends ONLY { responseMimeType: 'application/json', maxOutputTokens: 16384 }
 *       (zero temperature, topP, topK, or candidateCount) with MAX_TOKENS fallback retry.
 */

import {
  jsonResponse,
  sanitizeErrorMessage
} from '../_shared.js';
import {
  DEFAULT_GEMINI_MODELS,
  extractBearerToken,
  extractJsonFromModelText,
  fetchUserAiWallet,
  finalizePaidAiCredit,
  refundPaidAiCredit,
  resolveSupabaseBackendConfig,
  verifySupabaseUser
} from './ai-paper.js';

export const DAILY_EVAL_LIMIT = 2;
export const GLOBAL_EVAL_LIMIT = 150;
export const EVAL_COOLDOWN_SECONDS = 30;
export const EVAL_MAX_OUTPUT_TOKENS = 16384;

export const DEFAULT_EVAL_MODELS = DEFAULT_GEMINI_MODELS;

export const MAX_QP_IMAGES = 10;
export const MAX_KEY_IMAGES = 8;
export const MAX_REF_IMAGES = MAX_QP_IMAGES; // backwards-compatible export
export const MAX_SCRIPT_IMAGES = 16;
export const MAX_TEXT_SOURCE_CHARS = 32000;
export const MAX_COMBINED_BASE64_BYTES = Math.floor(7.5 * 1024 * 1024); // 7.5 MB combined base64 limit
export const MAX_EVAL_REQUEST_BODY_CHARS = Math.floor(9.8 * 1024 * 1024);

export const ALLOWED_IMAGE_MIME_TYPES = Object.freeze([
  'image/jpeg',
  'image/png',
  'image/webp'
]);

export const CANONICAL_ICSE_SUBJECTS = Object.freeze([
  'Physics',
  'Chemistry',
  'Biology',
  'Mathematics',
  'History & Civics',
  'Geography',
  'English Language',
  'English Literature',
  'Computer Applications',
  'Commercial Studies',
  'Economics',
  'Hindi',
  'Environmental Applications'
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
const ZERO_ATTEMPTED_ERROR_MESSAGE =
  'No readable handwritten answers matching this question paper were detected on the uploaded pages. Please rotate sideways photos upright (\u21BB), improve lighting, and try again.';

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

function roundHalf(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 2) / 2;
}

function roundTo1(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10) / 10;
}

/**
 * Maps raw subject strings or aliases to the canonical 13 ICSE Class X subject list.
 * Returns null if unrecognizable or generic ('auto', 'ICSE', '<string>', etc.).
 */
export function resolveCanonicalIcseSubject(rawInput) {
  const norm = cleanSingleLine(rawInput || '', 120)
    .toLowerCase()
    .replace(/[()[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!norm || norm === 'auto' || norm.startsWith('<string') || norm === 'icse' || norm === 'icse subject' || norm === 'unknown') {
    return null;
  }

  for (const canonical of CANONICAL_ICSE_SUBJECTS) {
    if (norm === canonical.toLowerCase()) {
      return canonical;
    }
  }

  if (/\bbiology\b|\bscience\s*paper\s*3\b|\bbio\b/.test(norm)) return 'Biology';
  if (/\bphysics\b|\bscience\s*paper\s*1\b|\bphy\b/.test(norm)) return 'Physics';
  if (/\bchemistry\b|\bscience\s*paper\s*2\b|\bchem\b/.test(norm)) return 'Chemistry';
  if (/\bmathematics\b|\bmaths?\b/.test(norm)) return 'Mathematics';
  if (/\bhistory\b|\bcivics\b|\bh\.?c\.?g\.?\s*paper\s*1\b/.test(norm)) return 'History & Civics';
  if (/\bgeography\b|\bh\.?c\.?g\.?\s*paper\s*2\b|\bgeo\b/.test(norm)) return 'Geography';
  if (/\bliterature\s+in\s+english\b|\benglish\s+literature\b|\benglish\s*paper\s*2\b|\bliterature\b/.test(norm)) return 'English Literature';
  if (/\benglish\s+language\b|\benglish\s*paper\s*1\b|^english$/.test(norm)) return 'English Language';
  if (/\bcomputer\s+applications?\b|\bcomputer\b|\bcta\b|\bjava\b/.test(norm)) return 'Computer Applications';
  if (/\bcommercial\s+studies\b|\bcommercial\s+applications?\b/.test(norm)) return 'Commercial Studies';
  if (/\beconomics\b|\beconomic\s+applications?\b/.test(norm)) return 'Economics';
  if (/\bhindi\b|\bsecond\s+language\b|\b2nd\s+language\b/.test(norm)) return 'Hindi';
  if (/\benvironmental\s+applications?\b|\benvironmental\s+science\b|\bevs\b|\beva\b/.test(norm)) return 'Environmental Applications';

  return null;
}

/**
 * Resolves the ordered, deduplicated Gemini Vision model chain for script evaluation,
 * synced with functions/api/ai-paper.js:
 * [env.GEMINI_EVAL_MODEL, env.GEMINI_MODEL, 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.6-flash']
 */
export function resolveEvaluatorModelChain(env = {}) {
  const candidates = [
    env && typeof env.GEMINI_EVAL_MODEL === 'string' ? cleanSingleLine(env.GEMINI_EVAL_MODEL, 80) : '',
    env && typeof env.GEMINI_MODEL === 'string' ? cleanSingleLine(env.GEMINI_MODEL, 80) : '',
    ...DEFAULT_EVAL_MODELS
  ];
  const seen = new Set();
  const ordered = [];
  for (const model of candidates) {
    if (!model || seen.has(model)) continue;
    seen.add(model);
    ordered.push(model);
  }
  return ordered;
}

/**
 * Strips API keys, auth tokens, and full upstream URLs from diagnostic detail strings and error logs.
 */
export function sanitizeDiagnosticDetail(rawMsg, env = {}, maxLen = 150) {
  let text = sanitizeErrorMessage(String(rawMsg || ''));
  const secretValues = [
    env && env.GEMINI_API_KEY,
    env && env.GEMINI_PAID_API_KEY,
    env && env.SUPABASE_ANON_KEY,
    env && env.SUPABASE_PUBLISHABLE_KEY,
    env && env.SUPABASE_SERVICE_ROLE_KEY
  ]
    .map(v => (typeof v === 'string' ? v.trim() : ''))
    .filter(v => v.length >= 6);

  for (const secret of secretValues) {
    text = text.split(secret).join('[REDACTED]');
  }

  text = text
    .replace(/https?:\/\/[^\s)'"]+/gi, '[REDACTED_URL]')
    .replace(/AIza[0-9A-Za-z_-]{16,}/g, '[REDACTED_KEY]')
    .replace(/sb_(?:secret|publishable)_[A-Za-z0-9_-]+/gi, '[REDACTED_KEY]')
    .replace(/([?&](?:key|api_key|apikey|token)=)[^&\s)'"]+/gi, '$1[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return text.slice(0, maxLen) || 'Upstream evaluation error';
}

/**
 * Strips leaked LLM chain-of-thought self-correction phrases and raw ASCII underscore subscripts.
 */
export function cleanChainOfThoughtAndNotation(rawStr, maxLen = 900) {
  let text = cleanText(rawStr, maxLen * 2);
  if (!text) return '';

  text = text
    .replace(/\bWait[!?,.:]*\s*/gi, '')
    .replace(/\bLet'?s\s+re-?verify:?[,\s]*/gi, '')
    .replace(/\bOn\s+second\s+thought,?\s*/gi, '')
    .replace(/\bHold\s+on[!?,.:]*\s*/gi, '')
    .replace(/\bHmm[!?,.:]*\s*/gi, '')
    .replace(/\bActually,\s*let'?s\s+(?:check|verify|recalculate)[^.?!]*[.?!]\s*/gi, '')
    // Convert raw ASCII underscore subscripts on physical variables (e.g. n_water -> n(water), v_max -> v(max))
    .replace(/\b([n\u03BCvfrRcCmMTPV])_([A-Za-z0-9]{2,14})\b/g, '$1($2)')
    .replace(/\s{2,}/g, ' ')
    .trim();

  if (/^[a-z]/.test(text)) {
    text = text.charAt(0).toUpperCase() + text.slice(1);
  }

  return text.slice(0, maxLen);
}

function cleanFilenameToTitle(rawFilename) {
  const base = cleanSingleLine(rawFilename || '', 180)
    .replace(/\.(?:pdf|jpe?g|png|webp)$/i, '')
    .replace(/[_\-]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (base.length < 3) return '';
  if (/^(?:img|dsc|pxl|pic|photo|image|scan|screenshot|whatsapp\s+image|document)\b[\s0-9().,:-]*$/i.test(base)) {
    return '';
  }
  return base.slice(0, 160);
}

export function deriveEvaluationPaperTitle({
  customTitle = '',
  sourcePaper = null,
  aiPaperTitle = '',
  questionPaperFileName = '',
  subject = 'ICSE Subject'
} = {}) {
  const cleanCustom = cleanSingleLine(customTitle, 220);
  if (cleanCustom.length >= 2) return cleanCustom;

  const sourceTitle = sourcePaper && typeof sourcePaper.title === 'string'
    ? cleanSingleLine(sourcePaper.title, 220)
    : '';
  if (sourceTitle.length >= 2) return sourceTitle;

  const fileDerived = cleanFilenameToTitle(questionPaperFileName);
  if (fileDerived.length >= 3) return fileDerived;

  const cleanAi = cleanSingleLine(aiPaperTitle, 220);
  const isPlaceholderAi =
    !cleanAi ||
    cleanAi.length < 3 ||
    /^<string/i.test(cleanAi) ||
    /checked\s+script$/i.test(cleanAi) ||
    /^actual\s+exam\s+title/i.test(cleanAi);
  if (!isPlaceholderAi) return cleanAi;

  const safeSubj = (!subject || subject.toLowerCase() === 'auto') ? 'Practice' : cleanSingleLine(subject, 80);
  return `ICSE Class X ${safeSubj || 'Subject'} Script Check`;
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

    const rawPageNum = Number(item.pageNumber);
    const pageNumber = Number.isInteger(rawPageNum) && rawPageNum >= 1 && rawPageNum <= 200
      ? rawPageNum
      : null;

    totalChars += rawB64.length;
    const entry = { mimeType, data: rawB64 };
    if (pageNumber !== null) entry.pageNumber = pageNumber;
    images.push(entry);
  }

  return { ok: true, images, base64Chars: totalChars };
}

export function validateAiEvaluateRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }

  const rawSubjStr = cleanSingleLine(body.subject !== undefined && body.subject !== null ? body.subject : 'auto', 80);
  let subject = 'auto';
  if (rawSubjStr && rawSubjStr.toLowerCase() !== 'auto') {
    if (rawSubjStr.length < 2) {
      return { ok: false, error: 'Please select a valid ICSE subject or Auto-detect.' };
    }
    subject = rawSubjStr;
  }

  const paperTitle = cleanSingleLine(body.paperTitle || '', 220);
  const questionPaperFileName = cleanSingleLine(body.questionPaperFileName || '', 180);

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

  const qpImgs = parseAndValidateImageArray(body.questionPaperImages, 'question paper', 0, MAX_QP_IMAGES);
  if (!qpImgs.ok) return qpImgs;

  const keyImgs = parseAndValidateImageArray(body.answerKeyImages, 'answer key', 0, MAX_KEY_IMAGES);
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
      error: 'Combined uploaded images exceed the 7.5 MB limit. Remove extra pages or re-compress photos.'
    };
  }

  return {
    ok: true,
    value: {
      subject,
      paperTitle,
      questionPaperFileName,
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
    return "Today's free site-wide script-checking pool (150/day) is full \u2014 resets at midnight IST. Unlock the \u20B947 Board Starter Pack for 10 instant checks!";
  }
  return `Daily limit of ${quota.limit} free script checks reached \u2014 resets at midnight IST. Unlock the \u20B947 Board Starter Pack for 10 extra checks with no expiry!`;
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
    lines.push(`\n=== ${sec.name || 'Section'} (${sec.marks || ''} Marks) \u2014 ${sec.subtitle || ''} ===`);
    const questions = Array.isArray(sec.questions) ? sec.questions : [];
    for (const q of questions) {
      if (!q) continue;
      lines.push(`${q.number || 'Question'} [${q.marks || ''} Marks] ${q.stem ? `\u2014 ${q.stem}` : ''}`);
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
  return lines.join('\n').slice(0, 38000);
}

/**
 * Builds multimodal Gemini prompt + inlineData parts.
 *  - ZERO hardcoded example numbers/scores/titles
 *  - Solve-before-score field ordering
 *  - Exhaustive 80-mark subpart coverage + pageCoverage receipt + detectedSubject
 *  - Hybrid support: includes BOTH questionPaperText AND questionPaperImages (and answerKeyText + answerKeyImages) when both exist
 */
export function buildCisceEvaluatorMultimodalParts(cleanInput, fetchedSourcePaper = null) {
  const isAutoSubject = !cleanInput.subject || cleanInput.subject.toLowerCase() === 'auto';
  const subjectPromptLine = isAutoSubject
    ? 'Auto-detect exact ICSE Class X subject from the Question Paper & Answer Script'
    : cleanInput.subject;

  const effectiveTitle = deriveEvaluationPaperTitle({
    customTitle: cleanInput.paperTitle,
    sourcePaper: fetchedSourcePaper,
    questionPaperFileName: cleanInput.questionPaperFileName,
    subject: isAutoSubject ? 'Practice' : cleanInput.subject
  });

  const scriptCount = Array.isArray(cleanInput.answerScriptImages) ? cleanInput.answerScriptImages.length : 0;

  const promptLines = [
    "You are a Senior CISCE (ICSE Class X) Chief Examiner evaluating a student's handwritten answer script.",
    '',
    `REQUESTED SUBJECT: ${subjectPromptLine}`,
    `CANONICAL ICSE SUBJECTS: ${CANONICAL_ICSE_SUBJECTS.join(', ')}`,
    `REQUESTED PAPER LABEL (DISPLAY LABEL ONLY \u2014 NEVER USE AS SUBJECT EVIDENCE): ${effectiveTitle}`,
    `UPLOADED HANDWRITTEN SCRIPT PAGES: ${scriptCount} (Page 1 through Page ${scriptCount})`,
    '',
    'STRICT INPUT SEPARATION, EXHAUSTIVE COVERAGE & EXAMINER RULES:',
    '1. STRICT INPUT SEPARATION: Content under QUESTION PAPER / ANSWER KEY is reference material ONLY (if a PoDha PDF contains a printed Marking Scheme, treat that printed marking scheme ONLY as the answer key, NEVER as student handwriting). Grade ONLY handwritten answers visibly present in the ANSWER SCRIPT PAGE images. NEVER invent answers for unuploaded pages or Section B if only Section A was uploaded.',
    `2. EXHAUSTIVE COVERAGE RULE: You MUST emit one "questions[]" object for EVERY SINGLE attempted question and subpart visible across ALL uploaded answer script pages (Page 1 through Page ${scriptCount}). NEVER sample, skip, or summarize only a few questions. For full 80-mark ICSE papers, list every attempted subpart in Q1, Q2 (including I\u2013V subparts), and all attempted Section B questions (including hand-drawn diagrams). Keep each field ultra-concise (roughly 10\u201314 words max) for correct 1-mark items so 55+ subparts fit comfortably inside the JSON response; reserve detailed step feedback for partial and incorrect items.`,
    `3. PAGE COVERAGE RECEIPT: Populate "pageCoverage" with one entry per uploaded answer script page (1..${scriptCount}) recording whether handwriting on that page was readable, every question/subpart label found on that page, and a brief legibility/diagram note.`,
    '4. SOLVE-BEFORE-SCORE ORDERING: For every question, you MUST first transcribe the exact handwritten text into "studentAnswerTranscription", independently determine the true CISCE answer into "verifiedCorrectAnswer" (using both reference text and attached diagram images), and write "comparisonVerdict" BEFORE deciding "awardedMarks".',
    '5. ANTI-MONOLOGUE RULE: NEVER output chain-of-thought or self-correction monologues inside "feedback" or "examinerSummary". FORBIDDEN phrases include "Wait", "Wait!", "Let\'s re-verify", "Actually", "On second thought", or writing "Incorrect" followed by "Awarding full mark". All verification happens in "verifiedCorrectAnswer" + "comparisonVerdict"; "feedback" must be final, authoritative, and 100% consistent with "awardedMarks".',
    '6. MCQ GRADING RULE: For 1-mark MCQs ("isMcq": true or 1-mark objective choice), grading is strictly binary (0 or full mark, never half-marks). If the student wrote the correct option letter OR the exact correct final value/option text, award full marks. NEVER set "mistakeType" to "missing_keywords" and NEVER populate "missingKeywords" on an MCQ.',
    '7. DIAGRAM LETTER / NUMBER MAPPING RULE: Whenever a Question Paper item asks students to match functions, structures, or descriptions to labeled letters or numbers on a diagram (e.g. a\u2013e, 1\u20135, A\u2013E), FIRST inspect the Question Paper diagram image to map every label/pointer to the exact anatomical or scientific part it points to, THEN grade the student\'s written letter/number against that mapped label (NEVER mark a student\'s letter wrong simply by comparing the letter string against the part name). State both the label and part name in "verifiedCorrectAnswer" (e.g. "(label) \u2014 Part Name"). If a diagram label is genuinely unreadable in the scan, explicitly note that instead of guessing wrong.',
    '8. EXACT QUESTION-NUMBER LOCK ON MCQs & SHORT ANSWERS: Always anchor each "questionNumber" strictly to the exact question text printed under that number in the Question Paper\u2014even if the student accidentally wrote the answer to a neighboring subpart under that number. NEVER blend two adjacent questions together, and NEVER invent an option letter or option text that is not printed in the Question Paper.',
    '9. STRICT SECTION B & MULTI-MARK AUDIT (NO RUBBER-STAMPING): Apply the same strict CISCE Board marking rigor to Section B (2-mark, 3-mark, and 5-mark structured answers) as Section A. Verify every factual claim, scientific term, hormone/organ/law name, diagram label, and cause-effect statement in each multi-mark answer individually. Award partial marks (e.g., half or 1 mark off) whenever an answer mixes up two concepts, includes an incorrect extra claim, misses a mandatory CISCE keyword, or gives an imprecise definition\u2014NEVER rubber-stamp Section B full marks just because the handwriting is neat or long.',
    '10. IGNORE MISLEADING PAPER TITLES FOR SUBJECT FEEDBACK: Treat the user-supplied "paperTitle" / REQUESTED PAPER LABEL purely as a display label, NEVER as evidence of the subject. Base "detectedSubject", "subject", "chapter", "repeatedPatterns" (mistakeInsights), "weakChapters", and "examinerSummary" (examinerRemarks) 100% on the actual Question Paper and Answer Script content (never mention chemistry equations, physics units, etc. when evaluating a Biology or non-matching subject paper).',
    '11. CISCE SCIENCE, BIOLOGY & MATHEMATICS ACCURACY REFERENCE RULES:',
    '   - Match the exact Section printed on the Question Paper (e.g., ICSE Biology Section A is Q1\u2013Q2 and Section B starts at Q3; Physics/Chemistry Section A is Q1\u2013Q3 and Section B starts at Q4).',
    '   - Reflection vs. refraction at normal incidence (i = 0\u00B0): plane-mirror reflection reverses the ray (\u03B4 = 180\u00B0), whereas refraction at normal incidence passes undeviated (\u03B4 = 0\u00B0).',
    '   - Lens power: P = 1 / f(m) (+ for convex/converging, - for concave/diverging); e.g., P = +2.5 D => f = +0.4 m = +40 cm.',
    '   - Check mandatory CISCE definition keywords ONLY on theory/definition questions (NOT MCQs).',
    '   - Use clean Unicode scientific notation (H\u2082O, Cu\u00B2\u207A, SO\u2084\u00B2\u207B, x\u00B2, kg m\u00B2 s\u207B\u00B2, \u00B0C, \u03A9, \u2192, \u21CC, \u03BC / n) \u2014 never raw ASCII underscores like n_water or raw LaTeX backslashes.',
    '',
    'OUTPUT CONTRACT \u2014 Return ONLY a single valid JSON object matching these exact keys and abstract types (no markdown fences, no extra top-level score totals):',
    '{',
    '  "paperTitle": "<string: actual exam title from QP or user input>",',
    '  "detectedSubject": "<string: exact ICSE Class X subject identified from the question paper / script>",',
    '  "subject": "<string>",',
    '  "paperMaxMarks": "<number: total max marks printed on the question paper, or sum of graded questions if unknown>",',
    '  "readabilityConfidence": "high | medium | low",',
    '  "examinerSummary": "<string: 2-3 concise sentences referring ONLY to sections/questions actually present on the uploaded answer pages>",',
    '  "repeatedPatterns": ["<string: 0-4 concrete patterns actually observed across wrong/partial questions>"],',
    '  "pageCoverage": [',
    '    {',
    '      "pageNumber": "<integer>",',
    '      "readable": "<boolean>",',
    '      "questionsFound": ["<string>"],',
    '      "note": "<string>"',
    '    }',
    '  ],',
    '  "questions": [',
    '    {',
    '      "questionNumber": "<string: e.g. Q1 (i), Q2 I (a), Q3 (ii)>",',
    '      "section": "Section A | Section B",',
    '      "chapter": "<string: exact ICSE Class X chapter name>",',
    '      "isMcq": "<boolean>",',
    '      "attempted": "<boolean: true ONLY if visibly written on the uploaded answer script images>",',
    '      "studentAnswerTranscription": "<string: exact verbatim transcription of what is handwritten on the uploaded script image, or \'Not attempted on uploaded pages\'>",',
    '      "verifiedCorrectAnswer": "<string: solve independently using provided answer key or CISCE Class X syllabus FIRST; state exact option letter + final value/key steps>",',
    '      "comparisonVerdict": "<string: 1 short sentence comparing studentAnswerTranscription against verifiedCorrectAnswer>",',
    '      "maxMarks": "<number>",',
    '      "awardedMarks": "<number: strictly consistent with comparisonVerdict; 0 if attempted=false; full maxMarks if studentAnswerTranscription matches verifiedCorrectAnswer>",',
    '      "status": "correct | partial | incorrect | unattempted",',
    '      "mistakeType": "null | conceptual_gap | missing_keywords | calculation_formula | units_diagram | misread_question | incomplete_step",',
    '      "missingKeywords": ["<string: empty [] for correct, unattempted, or 1-mark MCQs>"],',
    '      "feedback": "<string: final authoritative 1-2 sentence CISCE examiner comment>"',
    '    }',
    '  ]',
    '}'
  ];

  if (fetchedSourcePaper) {
    promptLines.push(
      '',
      '=== QUESTION PAPER & ANSWER KEY REFERENCE (FROM PODHA PAPER STUDIO \u2014 NOT STUDENT HANDWRITING) ===',
      serializeSourcePaperForEvaluator(fetchedSourcePaper)
    );
  }

  // HYBRID SUPPORT: Include extracted text AND attached QP/Key page/diagram images whenever both are provided!
  if (cleanInput.questionPaperText) {
    promptLines.push(
      '',
      '=== QUESTION PAPER REFERENCE TEXT (NOT STUDENT HANDWRITING) ===',
      cleanInput.questionPaperText
    );
  }

  if (cleanInput.answerKeyText) {
    promptLines.push(
      '',
      '=== ANSWER KEY / MARKING SCHEME REFERENCE TEXT (NOT STUDENT HANDWRITING) ===',
      cleanInput.answerKeyText
    );
  }

  const parts = [{ text: promptLines.join('\n') }];

  const qpImages = Array.isArray(cleanInput.questionPaperImages) ? cleanInput.questionPaperImages : [];
  qpImages.forEach((img, idx) => {
    const srcPageNote = img.pageNumber ? ` (PDF Page ${img.pageNumber})` : '';
    parts.push({
      text: `Question Paper Page / Diagram Image ${idx + 1} of ${qpImages.length}${srcPageNote} (REFERENCE ONLY \u2014 NOT STUDENT HANDWRITING):`
    });
    parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
  });

  const keyImages = Array.isArray(cleanInput.answerKeyImages) ? cleanInput.answerKeyImages : [];
  keyImages.forEach((img, idx) => {
    const srcPageNote = img.pageNumber ? ` (PDF Page ${img.pageNumber})` : '';
    parts.push({
      text: `Official Answer Key / Diagram Image ${idx + 1} of ${keyImages.length}${srcPageNote} (REFERENCE ONLY \u2014 NOT STUDENT HANDWRITING):`
    });
    parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
  });

  const scriptImages = Array.isArray(cleanInput.answerScriptImages) ? cleanInput.answerScriptImages : [];
  scriptImages.forEach((img, idx) => {
    parts.push({
      text: `ANSWER SCRIPT PAGE ${idx + 1} of ${scriptImages.length} (GRADE ONLY HANDWRITING & STUDENT DIAGRAMS VISIBLE HERE):`
    });
    parts.push({ inlineData: { mimeType: img.mimeType, data: img.data } });
  });

  return parts;
}

/**
 * Preserves any valid 'Section A' or 'Section B' returned by Gemini.
 * Only infers from questionNumber when rawSection is missing/placeholder:
 *  - Biology: Q1-Q2 -> Section A, Q3+ -> Section B
 *  - Other subjects: Q1-Q3 -> Section A, Q4+ -> Section B
 */
export function normalizeQuestionSection(rawSection, questionNumber, resolvedSubject = '') {
  const secStr = cleanSingleLine(rawSection || '', 40);
  // Ignore unreplaced schema placeholder "Section A | Section B"
  if (!/section\s*a\s*\|\s*section\s*b/i.test(secStr)) {
    if (/\bsection\s*b\b|\bsec\.?\s*b\b|\bpart\s*ii\b|^b$/i.test(secStr)) return 'Section B';
    if (/\bsection\s*a\b|\bsec\.?\s*a\b|\bpart\s*i\b|^a$/i.test(secStr)) return 'Section A';
  }

  const qMatch = String(questionNumber || '').match(/(?:^|\b)(?:Q(?:uestion)?\s*)?(\d+)/i);
  if (qMatch) {
    const qNum = parseInt(qMatch[1], 10);
    const isBiology = /\bbiology\b/i.test(String(resolvedSubject || ''));
    const secBStart = isBiology ? 3 : 4;
    if (Number.isFinite(qNum) && qNum >= secBStart) return 'Section B';
  }
  return 'Section A';
}

function isTranscriptionUnattempted(rawTranscription) {
  const t = String(rawTranscription || '').trim();
  if (!t) return true;
  if (/^(?:not\s+attempted|unattempted|blank|left\s+blank|none|n\/a|-+|\u2014+)$/i.test(t)) return true;
  return /\b(?:not\s+attempted|unattempted|left\s+blank|not\s+present\s+on\s+(?:the\s+)?uploaded|not\s+visible\s+on\s+(?:the\s+)?uploaded|no\s+(?:handwritten\s+)?answer\s+(?:written|found|present|visible|provided))\b/i.test(t);
}

function extractLeadingMcqOptionAndValue(rawText) {
  const cleaned = String(rawText || '')
    .replace(/^(?:correct\s+(?:option|answer)\s*[:=-]?\s*)/i, '')
    .trim();
  const optMatch = cleaned.match(/^\(?([a-dA-D])\)?(?:[.):\s-]+(.*))?$/);
  const optionLetter = optMatch ? optMatch[1].toLowerCase() : null;
  const rawRest = optMatch ? (optMatch[2] || '') : cleaned;
  const normValue = rawRest
    .toLowerCase()
    .replace(/[.,;]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { optionLetter, normValue };
}

function doesMcqTranscriptionMatchVerified(transcription, verified) {
  if (!transcription || !verified) return false;
  const stu = extractLeadingMcqOptionAndValue(transcription);
  const ver = extractLeadingMcqOptionAndValue(verified);

  if (stu.optionLetter && ver.optionLetter) {
    return stu.optionLetter === ver.optionLetter;
  }
  if (stu.normValue.length >= 2 && ver.normValue.length >= 2) {
    if (stu.normValue === ver.normValue) return true;
    if (
      stu.normValue.length >= 3 &&
      (ver.normValue.startsWith(`${stu.normValue} (`) || ver.normValue.startsWith(`${stu.normValue};`) || ver.normValue.startsWith(`${stu.normValue},`))
    ) {
      return true;
    }
  }
  return false;
}

function hasPositiveContradictionOverride(rawFeedback, rawVerdict) {
  const combined = `${rawVerdict || ''} ${rawFeedback || ''}`.trim();
  if (!combined) return false;

  if (
    /\b(?:award(?:ing)?\s+full\s+marks?|deserves?\s+full\s+marks?)\b/i.test(combined) &&
    !/\b(?:not|cannot|can't|never|don't|do\s+not)\s+award(?:ing)?\s+full\s+marks?\b/i.test(combined)
  ) {
    return true;
  }

  const match = combined.match(
    /\b(?:student(?:'s)?\s+answer(?:ed)?\b[^.!?\n]{0,70}\bis\s+correct|answer\s+is\s+correct|matches\s+(?:the\s+)?(?:verified\s+)?correct\s+answer|which\s+is\s+correct)\b/i
  );
  if (!match) return false;

  const tailAfterMatch = combined.slice((match.index || 0) + match[0].length);
  if (/\b(?:not\s+correct|is\s+incorrect|however\b[^.]*\bincorrect|but\b[^.]*\bincorrect)\b/i.test(tailAfterMatch)) {
    return false;
  }
  const prefixBeforeMatch = combined.slice(Math.max(0, (match.index || 0) - 20), match.index || 0);
  if (/\b(?:not|never|isn't)\s*$/i.test(prefixBeforeMatch)) {
    return false;
  }
  return true;
}

function normalizePageCoverageAndWarning(rawPageCoverage, uploadedPagesCount, attemptedQuestions, readabilityConfidence) {
  const capCount = Math.max(1, Math.min(MAX_SCRIPT_IMAGES, Math.floor(Number(uploadedPagesCount) || 1)));
  const hasExplicitRawCoverage = Array.isArray(rawPageCoverage) && rawPageCoverage.length > 0;
  const pageMap = new Map();

  if (hasExplicitRawCoverage) {
    for (let i = 0; i < rawPageCoverage.length; i++) {
      const item = rawPageCoverage[i];
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      let pNum = parseInt(item.pageNumber, 10);
      if (!Number.isInteger(pNum) || pNum < 1) pNum = i + 1;
      if (pNum > capCount || pageMap.has(pNum)) continue;

      const readable = typeof item.readable === 'boolean'
        ? item.readable
        : String(item.readable || '').toLowerCase() !== 'false';

      const questionsFound = Array.isArray(item.questionsFound)
        ? item.questionsFound
            .filter(q => typeof q === 'string')
            .map(q => cleanSingleLine(q, 48))
            .filter(q => q && !/^<string/i.test(q))
            .slice(0, 35)
        : [];

      let note = cleanChainOfThoughtAndNotation(cleanSingleLine(item.note || '', 180), 180);
      if (/^<string/i.test(note)) note = '';

      pageMap.set(pNum, {
        pageNumber: pNum,
        readable,
        questionsFound,
        note: note || (readable && questionsFound.length > 0 ? 'Handwriting read clearly.' : 'Low legibility or no matching answers detected.')
      });
    }

    for (let p = 1; p <= capCount; p++) {
      if (!pageMap.has(p)) {
        pageMap.set(p, {
          pageNumber: p,
          readable: false,
          questionsFound: [],
          note: 'Page omitted from scan summary; verify orientation and legibility.'
        });
      }
    }
  } else if (capCount === 1) {
    pageMap.set(1, {
      pageNumber: 1,
      readable: readabilityConfidence !== 'low',
      questionsFound: attemptedQuestions.slice(0, 35).map(q => q.questionNumber),
      note: readabilityConfidence === 'low' ? 'Low handwriting readability reported.' : 'Handwriting read clearly.'
    });
  } else {
    // Multi-page upload where model omitted pageCoverage array
    for (let p = 1; p <= capCount; p++) {
      pageMap.set(p, {
        pageNumber: p,
        readable: readabilityConfidence !== 'low',
        questionsFound: p === 1 ? attemptedQuestions.slice(0, 35).map(q => q.questionNumber) : [],
        note: p === 1
          ? 'Combined questions extracted.'
          : 'Per-page breakdown not returned; verify all questions on this page appear below.'
      });
    }
  }

  const pageCoverage = Array.from(pageMap.values()).sort((a, b) => a.pageNumber - b.pageNumber);

  const warningParts = [];
  if (capCount >= 4 && attemptedQuestions.length <= 5) {
    warningParts.push(
      `Only ${attemptedQuestions.length} attempted question${attemptedQuestions.length === 1 ? '' : 's'} extracted across ${capCount} uploaded pages.`
    );
  }

  const flaggedPages = pageCoverage.filter(pg => {
    if (pg.readable === false) return true;
    if ((hasExplicitRawCoverage || capCount >= 4) && pg.questionsFound.length === 0) return true;
    return false;
  });
  if (flaggedPages.length > 0) {
    const labels = flaggedPages.map(pg => `P${pg.pageNumber}`).join(', ');
    warningParts.push(
      `Check ${labels} for sideways orientation (\u21BB), blur, or blank/unmatched content.`
    );
  }

  const coverageWarning = warningParts.length > 0 ? warningParts.join(' ') : null;
  return { pageCoverage, coverageWarning };
}

function buildDeterministicExaminerSummary({
  awardedMarks,
  attemptedMaxMarks,
  attemptedPercentage,
  paperMaxMarks,
  isPartialScript,
  attemptedCount,
  sectionA,
  sectionB,
  mistakeBreakdown,
  weakChapters
}) {
  const scopePart = isPartialScript
    ? ` across ${attemptedCount} attempted question${attemptedCount === 1 ? '' : 's'} (partial script check of ${paperMaxMarks}-mark paper; unuploaded sections excluded)`
    : ` across ${attemptedCount} graded question${attemptedCount === 1 ? '' : 's'}`;

  const secParts = [];
  if (sectionA.attemptedCount > 0) {
    secParts.push(`Section A: ${sectionA.awarded}/${sectionA.attemptedMax} (${sectionA.percentage}%)`);
  }
  if (sectionB.attemptedCount > 0) {
    secParts.push(`Section B: ${sectionB.awarded}/${sectionB.attemptedMax} (${sectionB.percentage}%)`);
  }
  const secSentence = secParts.length > 0 ? ` ${secParts.join('; ')}.` : '';

  if (weakChapters.length === 0 || awardedMarks >= attemptedMaxMarks) {
    return `Scored ${awardedMarks}/${attemptedMaxMarks} (${attemptedPercentage}%)${scopePart}.${secSentence} Accurate CISCE presentation across all attempted questions.`;
  }

  const topMistakeEntry = MISTAKE_TYPES
    .map(k => [k, mistakeBreakdown[k] || 0])
    .sort((a, b) => b[1] - a[1])[0];
  const mistakeNote = topMistakeEntry && topMistakeEntry[1] > 0
    ? ` Primary deduction area: ${MISTAKE_TYPE_LABELS[topMistakeEntry[0]]} (${topMistakeEntry[1]} question${topMistakeEntry[1] === 1 ? '' : 's'}).`
    : '';
  const focusNote = ` Focus revision on ${weakChapters.slice(0, 3).join(', ')}.`;

  return `Scored ${awardedMarks}/${attemptedMaxMarks} (${attemptedPercentage}%)${scopePart}.${secSentence}${mistakeNote}${focusNote}`;
}

/**
 * Pure, deterministic server-side reconciliation engine:
 *  - Resolves canonical ICSE subject (supporting 'auto' & custom-upload subject mismatch auto-correction)
 *  - Preserves Gemini Section A/B tags while inferring missing tags with Biology Q3+ Section B awareness
 *  - Reconciles per-question marks, contradictions, MCQ rules, and chain-of-thought leaks
 *  - Rejects zero-attempt / unreadable scripts (zeroAttempted: true -> HTTP 422)
 *  - Normalizes pageCoverage receipt & coverageWarning
 *  - Computes top-level totals, partial-script metadata, Section A/B stats, mistake counts,
 *    and weak chapters 100% deterministically from attempted questions[].
 */
export function reconcileEvaluationReport(rawAiJson, context = {}) {
  if (!rawAiJson || typeof rawAiJson !== 'object' || Array.isArray(rawAiJson)) {
    return { ok: false, code: 'INVALID_AI_SCHEMA', error: 'Evaluation response is not a JSON object.' };
  }

  if (!Array.isArray(rawAiJson.questions)) {
    return { ok: false, code: 'INVALID_AI_SCHEMA', error: 'Evaluation must contain a questions array.' };
  }

  if (rawAiJson.questions.length > 160) {
    return { ok: false, code: 'INVALID_AI_SCHEMA', error: 'Evaluation exceeds maximum supported question count.' };
  }

  if (rawAiJson.questions.length === 0) {
    return {
      ok: false,
      code: 'ZERO_ATTEMPTED_QUESTIONS',
      zeroAttempted: true,
      statusCode: 422,
      error: ZERO_ATTEMPTED_ERROR_MESSAGE
    };
  }

  // 1. Subject Auto-Detection & Mismatch Resolution
  const hasSourcePaper = Boolean(context.hasSourcePaper || context.sourcePaper);
  const submittedRaw = cleanSingleLine(
    context.submittedSubject !== undefined ? context.submittedSubject : (context.fallbackSubject || ''),
    80
  );
  const isAutoRequested = !submittedRaw || submittedRaw.toLowerCase() === 'auto';
  const submittedCanonical = isAutoRequested ? null : resolveCanonicalIcseSubject(submittedRaw);

  const detectedCanonical =
    resolveCanonicalIcseSubject(rawAiJson.detectedSubject) ||
    resolveCanonicalIcseSubject(rawAiJson.subject);
  const sourceCanonical = context.sourcePaper && context.sourcePaper.subject
    ? resolveCanonicalIcseSubject(context.sourcePaper.subject)
    : null;

  let subject = 'ICSE Subject';
  let selectedSubjectMismatch = false;
  let originalSelectedSubject = null;

  if (hasSourcePaper) {
    subject =
      sourceCanonical ||
      cleanSingleLine(context.sourcePaper && context.sourcePaper.subject, 80) ||
      submittedCanonical ||
      detectedCanonical ||
      'ICSE Subject';
  } else if (isAutoRequested) {
    const cleanAiSubj = cleanSingleLine(rawAiJson.detectedSubject || rawAiJson.subject || '', 80);
    const validRawSubj = cleanAiSubj && !/^<string/i.test(cleanAiSubj) ? cleanAiSubj : '';
    subject = detectedCanonical || validRawSubj || 'ICSE Subject';
  } else if (detectedCanonical && detectedCanonical.toLowerCase() !== (submittedCanonical || submittedRaw).toLowerCase()) {
    subject = detectedCanonical;
    selectedSubjectMismatch = true;
    originalSelectedSubject = submittedCanonical || submittedRaw;
  } else {
    subject = submittedCanonical || submittedRaw || detectedCanonical || 'ICSE Subject';
  }

  const detectedSubject = detectedCanonical || subject;

  const paperTitle = deriveEvaluationPaperTitle({
    customTitle: context.customTitle || context.fallbackTitle || '',
    sourcePaper: context.sourcePaper || null,
    aiPaperTitle: rawAiJson.paperTitle || '',
    questionPaperFileName: context.questionPaperFileName || '',
    subject
  });

  const rawConf = cleanSingleLine(rawAiJson.readabilityConfidence || 'medium', 20).toLowerCase();
  const readabilityConfidence = ['high', 'medium', 'low'].includes(rawConf) ? rawConf : 'medium';

  const normalizedQuestions = [];

  for (let i = 0; i < rawAiJson.questions.length; i++) {
    const rq = rawAiJson.questions[i];
    if (!rq || typeof rq !== 'object' || Array.isArray(rq)) {
      return { ok: false, code: 'INVALID_AI_SCHEMA', error: `Question entry ${i + 1} is invalid.` };
    }

    const rawMaxNum = Number(rq.maxMarks);
    if (!Number.isFinite(rawMaxNum) || rawMaxNum <= 0) {
      return { ok: false, code: 'INVALID_AI_SCHEMA', error: `Question ${i + 1} has invalid maxMarks.` };
    }
    const maxMarks = Math.min(20, Math.max(0.5, roundHalf(rawMaxNum)));

    const questionNumber = cleanSingleLine(rq.questionNumber || `Q${i + 1}`, 40);
    const section = normalizeQuestionSection(rq.section, questionNumber, subject);
    const rawChapterClean = cleanSingleLine(rq.chapter || '', 120);
    const chapter = (rawChapterClean && !/^<string/i.test(rawChapterClean)) ? rawChapterClean : subject;
    const isMcq = Boolean(rq.isMcq) || (/^Q(?:uestion)?\s*1\s*\(/i.test(questionNumber) && maxMarks === 1);

    const rawTranscriptionInput = cleanText(
      rq.studentAnswerTranscription !== undefined
        ? rq.studentAnswerTranscription
        : (rq.studentAnswerSummary || ''),
      700
    );
    const hasLegacySummaryOnly =
      rq.attempted === undefined &&
      rq.studentAnswerTranscription === undefined &&
      !rawTranscriptionInput &&
      Number(rq.awardedMarks) > 0;

    const verifiedCorrectAnswer = cleanChainOfThoughtAndNotation(
      rq.verifiedCorrectAnswer !== undefined
        ? rq.verifiedCorrectAnswer
        : (rq.modelAnswerSnippet || ''),
      900
    );
    const comparisonVerdict = cleanChainOfThoughtAndNotation(rq.comparisonVerdict || '', 500);

    const rawStatusLower = cleanSingleLine(rq.status || '', 24).toLowerCase();
    const explicitlyUnattempted =
      rq.attempted === false ||
      rawStatusLower === 'unattempted' ||
      (!hasLegacySummaryOnly && isTranscriptionUnattempted(rawTranscriptionInput));

    if (explicitlyUnattempted) {
      const cleanUnattemptedText = 'Not attempted on uploaded pages';
      normalizedQuestions.push({
        questionNumber,
        section,
        chapter,
        isMcq,
        attempted: false,
        studentAnswerTranscription: cleanUnattemptedText,
        studentAnswerSummary: cleanUnattemptedText,
        verifiedCorrectAnswer,
        modelAnswerSnippet: verifiedCorrectAnswer,
        comparisonVerdict: comparisonVerdict || 'Question not attempted on uploaded script pages.',
        maxMarks,
        awardedMarks: 0,
        status: 'unattempted',
        mistakeType: null,
        missingKeywords: [],
        feedback: 'Not attempted on uploaded answer script pages.'
      });
      continue;
    }

    // Attempted question
    let awardedMarks = Number.isFinite(Number(rq.awardedMarks)) ? Number(rq.awardedMarks) : 0;
    awardedMarks = (isMcq && maxMarks === 1) ? Math.round(awardedMarks) : roundHalf(awardedMarks);
    awardedMarks = Math.min(maxMarks, Math.max(0, awardedMarks));

    const rawFeedbackStr = String(rq.feedback || '');
    const rawVerdictStr = String(rq.comparisonVerdict || '');
    let reconciledFromContradiction = false;

    if (maxMarks === 1 && awardedMarks === 0) {
      const verdictContradictsZero = hasPositiveContradictionOverride(rawFeedbackStr, rawVerdictStr);
      const mcqExactMatch = isMcq && doesMcqTranscriptionMatchVerified(rawTranscriptionInput, verifiedCorrectAnswer);
      if (verdictContradictsZero || mcqExactMatch) {
        awardedMarks = maxMarks;
        reconciledFromContradiction = true;
      }
    }

    const status = awardedMarks >= maxMarks
      ? 'correct'
      : (awardedMarks <= 0 ? 'incorrect' : 'partial');

    let missingKeywords = Array.isArray(rq.missingKeywords)
      ? rq.missingKeywords
          .filter(k => typeof k === 'string')
          .map(k => cleanChainOfThoughtAndNotation(cleanSingleLine(k, 80), 80))
          .filter(k => k && !/^<string/i.test(k))
          .slice(0, 8)
      : [];

    const rawMistake = cleanSingleLine(rq.mistakeType || '', 40).toLowerCase();
    let mistakeType = null;

    if (status === 'correct') {
      mistakeType = null;
      missingKeywords = [];
    } else {
      let candidate = MISTAKE_TYPES.includes(rawMistake) ? rawMistake : null;
      if (isMcq && maxMarks === 1) {
        missingKeywords = [];
        if (candidate === 'missing_keywords') {
          candidate = 'conceptual_gap';
        }
      }
      mistakeType = candidate || 'conceptual_gap';
    }

    let feedback = '';
    if (reconciledFromContradiction) {
      feedback = verifiedCorrectAnswer
        ? `Correct. ${verifiedCorrectAnswer}`
        : 'Correct answer awarded full mark.';
    } else {
      feedback = cleanChainOfThoughtAndNotation(rawFeedbackStr, 900);
      if (status === 'correct' && /^incorrect\b/i.test(feedback)) {
        feedback = verifiedCorrectAnswer
          ? `Correct. ${verifiedCorrectAnswer}`
          : 'Full marks awarded per CISCE marking scheme.';
      }
      if (!feedback) {
        feedback = status === 'correct'
          ? 'Full marks awarded per CISCE marking scheme.'
          : 'Evaluated per CISCE Class X step-marking rubric.';
      }
    }

    const cleanStudentText = cleanChainOfThoughtAndNotation(
      rawTranscriptionInput || 'Attempted on answer script.',
      700
    );

    normalizedQuestions.push({
      questionNumber,
      section,
      chapter,
      isMcq,
      attempted: true,
      studentAnswerTranscription: cleanStudentText,
      studentAnswerSummary: cleanStudentText,
      verifiedCorrectAnswer,
      modelAnswerSnippet: verifiedCorrectAnswer,
      comparisonVerdict,
      maxMarks,
      awardedMarks,
      status,
      mistakeType,
      missingKeywords,
      feedback
    });
  }

  // 2. Zero-Attempt / Unreadable Script Guard
  const attemptedQuestions = normalizedQuestions.filter(q => q.attempted);
  if (attemptedQuestions.length === 0) {
    return {
      ok: false,
      code: 'ZERO_ATTEMPTED_QUESTIONS',
      zeroAttempted: true,
      statusCode: 422,
      error: ZERO_ATTEMPTED_ERROR_MESSAGE
    };
  }

  // 3. Page Coverage Receipt & Sparse/Unreadable Warning
  const uploadedPagesCount = Math.max(
    1,
    Math.min(
      MAX_SCRIPT_IMAGES,
      Math.floor(
        Number(context.uploadedPagesCount) ||
        (Array.isArray(rawAiJson.pageCoverage) && rawAiJson.pageCoverage.length) ||
        1
      )
    )
  );
  const { pageCoverage, coverageWarning } = normalizePageCoverageAndWarning(
    rawAiJson.pageCoverage,
    uploadedPagesCount,
    attemptedQuestions,
    readabilityConfidence
  );

  // 4. Deterministic Aggregates & Partial-Script Mode (strictly from attemptedQuestions)
  const awardedMarks = roundHalf(attemptedQuestions.reduce((sum, q) => sum + q.awardedMarks, 0));
  const attemptedMaxMarks = roundHalf(attemptedQuestions.reduce((sum, q) => sum + q.maxMarks, 0));

  const sourcePaperMax = Number(context.sourcePaper && context.sourcePaper.maxMarks) || 0;
  const rawPaperMaxCandidate = Number(rawAiJson.paperMaxMarks ?? rawAiJson.maxMarks) || 0;
  const boundedAiPaperMax = rawPaperMaxCandidate > 0 && rawPaperMaxCandidate <= 200 ? roundHalf(rawPaperMaxCandidate) : 0;

  const paperMaxMarks = sourcePaperMax > 0
    ? roundHalf(sourcePaperMax)
    : Math.max(boundedAiPaperMax, attemptedMaxMarks);

  const isPartialScript = paperMaxMarks > 0 && attemptedMaxMarks < paperMaxMarks * 0.85;
  const attemptedPercentage = attemptedMaxMarks > 0
    ? roundTo1(Math.min(100, Math.max(0, (awardedMarks / attemptedMaxMarks) * 100)))
    : 0;
  const fullPaperPercentage = paperMaxMarks > 0
    ? roundTo1(Math.min(100, Math.max(0, (awardedMarks / paperMaxMarks) * 100)))
    : attemptedPercentage;

  const effectiveFullMax = Math.max(paperMaxMarks, attemptedMaxMarks);
  const maxMarks = isPartialScript ? attemptedMaxMarks : effectiveFullMax;
  const percentage = isPartialScript
    ? attemptedPercentage
    : roundTo1(Math.min(100, Math.max(0, (awardedMarks / effectiveFullMax) * 100)));

  const buildSectionStat = (secLabel) => {
    const secQuestions = attemptedQuestions.filter(q => q.section === secLabel);
    const attemptedCount = secQuestions.length;
    if (attemptedCount === 0) {
      return {
        attemptedCount: 0,
        awarded: 0,
        attemptedMax: 0,
        max: 0,
        percentage: null,
        notes: `${secLabel} not attempted on uploaded pages.`
      };
    }
    const secAwarded = roundHalf(secQuestions.reduce((sum, q) => sum + q.awardedMarks, 0));
    const secAttemptedMax = roundHalf(secQuestions.reduce((sum, q) => sum + q.maxMarks, 0));
    const secPct = secAttemptedMax > 0
      ? roundTo1(Math.min(100, Math.max(0, (secAwarded / secAttemptedMax) * 100)))
      : 0;
    return {
      attemptedCount,
      awarded: secAwarded,
      attemptedMax: secAttemptedMax,
      max: secAttemptedMax,
      percentage: secPct,
      notes: `${secAwarded}/${secAttemptedMax} (${secPct}%) across ${attemptedCount} attempted question${attemptedCount === 1 ? '' : 's'}.`
    };
  };

  const sectionBreakdown = {
    sectionA: buildSectionStat('Section A'),
    sectionB: buildSectionStat('Section B')
  };

  const mistakeBreakdown = {};
  for (const key of MISTAKE_TYPES) {
    mistakeBreakdown[key] = 0;
  }
  for (const q of attemptedQuestions) {
    if ((q.status === 'incorrect' || q.status === 'partial') && q.mistakeType && mistakeBreakdown[q.mistakeType] !== undefined) {
      mistakeBreakdown[q.mistakeType] += 1;
    }
  }

  const weakChapterMap = new Map();
  for (const q of attemptedQuestions) {
    const lost = roundHalf(q.maxMarks - q.awardedMarks);
    if (lost <= 0) continue;
    const key = q.chapter.toLowerCase();
    const existing = weakChapterMap.get(key);
    if (existing) {
      existing.marksLost = roundHalf(existing.marksLost + lost);
      existing.questionCount += 1;
    } else {
      weakChapterMap.set(key, {
        chapter: q.chapter,
        marksLost: lost,
        questionCount: 1
      });
    }
  }

  const weakChapters = Array.from(weakChapterMap.values())
    .sort((a, b) => b.marksLost - a.marksLost || b.questionCount - a.questionCount || a.chapter.localeCompare(b.chapter))
    .slice(0, 6)
    .map(item => item.chapter);

  let repeatedPatterns = [];
  if (weakChapters.length > 0 && Array.isArray(rawAiJson.repeatedPatterns)) {
    repeatedPatterns = rawAiJson.repeatedPatterns
      .filter(p => typeof p === 'string')
      .map(p => cleanChainOfThoughtAndNotation(cleanSingleLine(p, 240), 240))
      .filter(p => {
        if (!p || /^<string/i.test(p)) return false;
        if (sectionBreakdown.sectionB.attemptedCount === 0 && /\bsection\s*b\b/i.test(p)) return false;
        if (sectionBreakdown.sectionA.attemptedCount === 0 && /\bsection\s*a\b/i.test(p)) return false;
        return true;
      })
      .slice(0, 4);
  }

  let examinerSummary = cleanChainOfThoughtAndNotation(rawAiJson.examinerSummary || '', 1100);
  const mentionsUnattemptedSecB =
    sectionBreakdown.sectionB.attemptedCount === 0 && /\bsection\s*b\b/i.test(examinerSummary);
  const mentionsUnattemptedSecA =
    sectionBreakdown.sectionA.attemptedCount === 0 && /\bsection\s*a\b/i.test(examinerSummary);
  const hasPlaceholderOrHallucinatedSummary =
    !examinerSummary ||
    examinerSummary.length < 16 ||
    /^<string/i.test(examinerSummary) ||
    mentionsUnattemptedSecB ||
    mentionsUnattemptedSecA;

  if (hasPlaceholderOrHallucinatedSummary) {
    examinerSummary = buildDeterministicExaminerSummary({
      awardedMarks,
      attemptedMaxMarks,
      attemptedPercentage,
      paperMaxMarks,
      isPartialScript,
      attemptedCount: attemptedQuestions.length,
      sectionA: sectionBreakdown.sectionA,
      sectionB: sectionBreakdown.sectionB,
      mistakeBreakdown,
      weakChapters
    });
  }

  return {
    ok: true,
    evaluation: {
      paperTitle,
      subject,
      detectedSubject,
      selectedSubjectMismatch,
      originalSelectedSubject,
      maxMarks,
      awardedMarks,
      percentage,
      isPartialScript,
      attemptedMaxMarks,
      paperMaxMarks,
      attemptedPercentage,
      fullPaperPercentage,
      readabilityConfidence,
      uploadedPagesCount,
      pageCoverage,
      coverageWarning,
      examinerSummary,
      sectionBreakdown,
      mistakeBreakdown,
      weakChapters,
      repeatedPatterns,
      questions: normalizedQuestions
    }
  };
}

// Backwards-compatible alias
export const validateEvaluationSchema = reconcileEvaluationReport;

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

    const rawSecAMax = item.sectionAMax !== undefined ? item.sectionAMax : item.section_a_max;
    const rawSecAAwarded = item.sectionAAwarded !== undefined ? item.sectionAAwarded : item.section_a_awarded;
    const rawSecBMax = item.sectionBMax !== undefined ? item.sectionBMax : item.section_b_max;
    const rawSecBAwarded = item.sectionBAwarded !== undefined ? item.sectionBAwarded : item.section_b_awarded;

    const secAMax = rawSecAMax !== null && rawSecAMax !== undefined ? Number(rawSecAMax) : 0;
    const secAAwarded = rawSecAAwarded !== null && rawSecAAwarded !== undefined ? Number(rawSecAAwarded) : 0;
    const secBMax = rawSecBMax !== null && rawSecBMax !== undefined ? Number(rawSecBMax) : 0;
    const secBAwarded = rawSecBAwarded !== null && rawSecBAwarded !== undefined ? Number(rawSecBAwarded) : 0;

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

    const evalJson = item.evaluation || item.evaluation_json || null;
    const isPartialScript = Boolean(
      item.isPartialScript !== undefined
        ? item.isPartialScript
        : (evalJson && evalJson.isPartialScript)
    );

    return {
      id: item.id,
      date: item.createdAt || item.created_at || null,
      paperTitle: item.paperTitle || item.paper_title || 'Practice Test',
      subject: item.subject || 'ICSE',
      isPartialScript,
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

async function refreshEvalQuotaBestEffort(fallbackQuota, accessToken, sbConfig, fetchImpl) {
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
    if (!res.ok) return fallbackQuota;
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') return fallbackQuota;
    return normalizeEvalQuotaPayload(data);
  } catch {
    return fallbackQuota;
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
    .map(r => {
      const evalJson = r.evaluation_json && typeof r.evaluation_json === 'object' ? r.evaluation_json : null;
      const maxMarks = Number(r.max_marks) || 0;
      return {
        id: r.id,
        subject: cleanSingleLine(r.subject || 'ICSE', 100),
        paperTitle: cleanSingleLine(r.paper_title || 'Practice Test', 240),
        sourcePaperId: typeof r.source_paper_id === 'string' ? r.source_paper_id : null,
        maxMarks,
        awardedMarks: Number(r.awarded_marks) || 0,
        percentage: Number(r.percentage) || 0,
        isPartialScript: Boolean(evalJson && evalJson.isPartialScript),
        paperMaxMarks: Number(evalJson && evalJson.paperMaxMarks) || maxMarks,
        attemptedMaxMarks: Number(evalJson && evalJson.attemptedMaxMarks) || maxMarks,
        sectionAAwarded: r.section_a_awarded !== null && r.section_a_awarded !== undefined ? Number(r.section_a_awarded) : null,
        sectionAMax: r.section_a_max !== null && r.section_a_max !== undefined ? Number(r.section_a_max) : null,
        sectionBAwarded: r.section_b_awarded !== null && r.section_b_awarded !== undefined ? Number(r.section_b_awarded) : null,
        sectionBMax: r.section_b_max !== null && r.section_b_max !== undefined ? Number(r.section_b_max) : null,
        weakChapters: Array.isArray(r.weak_chapters) ? r.weak_chapters : [],
        mistakeCounts: r.mistake_counts && typeof r.mistake_counts === 'object' ? r.mistake_counts : {},
        evaluation: evalJson,
        createdAt: typeof r.created_at === 'string' ? r.created_at : null
      };
    });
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

const RETRYABLE_GEMINI_HTTP_STATUSES = new Set([404, 429, 500, 502, 503, 504]);

function mapHttpStatusToDiagnosticCode(status) {
  if (status === 429) return 'GEMINI_429';
  if (status === 404) return 'GEMINI_404';
  if (status === 504) return 'GEMINI_TIMEOUT';
  return 'GEMINI_503';
}

function extractShortUpstreamErrorSummary(rawBodyText) {
  const raw = String(rawBodyText || '').trim();
  if (!raw) return '';
  try {
    const parsed = JSON.parse(raw);
    const errObj = parsed && typeof parsed.error === 'object' ? parsed.error : null;
    if (errObj) {
      const statusTag = typeof errObj.status === 'string' ? errObj.status.trim() : '';
      const msg = typeof errObj.message === 'string' ? errObj.message.trim() : '';
      if (statusTag && msg) return `${statusTag}: ${msg.slice(0, 100)}`;
      if (msg) return msg.slice(0, 110);
      if (statusTag) return statusTag;
    }
  } catch {
    // non-JSON upstream body
  }
  return raw.slice(0, 110);
}

export async function evaluateScriptWithGeminiFallback(cleanInput, fetchedSourcePaper, env = {}, fetchImpl = fetch, options = {}) {
  const usePaidKey = options && options.billingSource === 'paid';
  const apiKey = usePaidKey
    ? String((env && (env.GEMINI_PAID_API_KEY || env.GEMINI_API_KEY)) || '').trim()
    : String((env && env.GEMINI_API_KEY) || '').trim();

  if (!apiKey) {
    const err = new Error('AI script evaluation is not configured on this server.');
    err.code = 'MISSING_GEMINI_KEY';
    err.errorCode = 'MISSING_GEMINI_KEY';
    err.detail = 'Missing Gemini API key configuration';
    err.statusCode = 503;
    throw err;
  }

  const models = resolveEvaluatorModelChain(env);
  const parts = buildCisceEvaluatorMultimodalParts(cleanInput, fetchedSourcePaper);

  // CRITICAL: Send ONLY responseMimeType & maxOutputTokens: 16384 (NO temperature/topP/topK/candidateCount)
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
  let lastDetail = '';
  let lastErrorCode = '';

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
      lastStatus = 504;
      lastErrorCode = 'GEMINI_TIMEOUT';
      lastDetail = sanitizeDiagnosticDetail(
        `${model} network/timeout (${(netErr && netErr.message) || 'fetch failed'})`,
        env
      );
      console.error(`[ai-evaluate] ${lastErrorCode} on ${model}: ${lastDetail}`);
      if (idx < models.length - 1) continue;
      break;
    }

    if (RETRYABLE_GEMINI_HTTP_STATUSES.has(res.status)) {
      const errBody = await res.text().catch(() => '');
      const shortSummary = extractShortUpstreamErrorSummary(errBody);
      lastStatus = res.status;
      lastErrorCode = mapHttpStatusToDiagnosticCode(res.status);
      lastDetail = sanitizeDiagnosticDetail(
        `${model} HTTP ${res.status}${shortSummary ? ` (${shortSummary})` : ''}`,
        env
      );
      console.error(`[ai-evaluate] ${lastErrorCode} on ${model}: ${lastDetail}`);
      if (idx < models.length - 1) continue;
      break;
    }

    if (!res.ok) {
      const errBody = await res.text().catch(() => '');
      const shortSummary = extractShortUpstreamErrorSummary(errBody);
      const safeDetail = sanitizeDiagnosticDetail(
        `${model} HTTP ${res.status}${shortSummary ? ` (${shortSummary})` : ''}`,
        env
      );
      console.error(`[ai-evaluate] GEMINI_503 on ${model}: ${safeDetail}`);
      const err = new Error(safeDetail);
      err.errorCode = 'GEMINI_503';
      err.code = 'GEMINI_503';
      err.detail = safeDetail;
      err.statusCode = 502;
      throw err;
    }

    const data = await res.json().catch(() => null);
    const candidate = data && Array.isArray(data.candidates) ? data.candidates[0] : null;
    const finishReason = candidate && typeof candidate.finishReason === 'string'
      ? candidate.finishReason.trim().toUpperCase()
      : '';
    const candParts =
      candidate &&
      candidate.content &&
      Array.isArray(candidate.content.parts)
        ? candidate.content.parts
        : [];

    const combinedText = candParts
      .map(p => (p && typeof p.text === 'string' ? p.text : ''))
      .join('')
      .trim();

    // Explicit MAX_TOKENS truncation detection -> retry next fallback model before returning 502 & refunding
    if (finishReason === 'MAX_TOKENS') {
      lastStatus = 502;
      lastErrorCode = 'GEMINI_TRUNCATED';
      lastDetail = sanitizeDiagnosticDetail(`${model} hit MAX_TOKENS (${EVAL_MAX_OUTPUT_TOKENS})`, env);
      console.error(`[ai-evaluate] ${lastErrorCode} on ${model}: ${lastDetail}`);
      if (idx < models.length - 1) continue;
      break;
    }

    const parsedJson = extractJsonFromModelText(combinedText);
    if (!parsedJson) {
      lastStatus = 502;
      lastErrorCode = 'GEMINI_BAD_JSON';
      lastDetail = sanitizeDiagnosticDetail(
        `${model} returned malformed JSON${finishReason ? ` (finishReason=${finishReason})` : ''}`,
        env
      );
      console.error(`[ai-evaluate] ${lastErrorCode} on ${model}: ${lastDetail}`);
      if (idx < models.length - 1) continue;
      break;
    }

    const reconciled = reconcileEvaluationReport(parsedJson, {
      submittedSubject: cleanInput.subject,
      fallbackSubject: cleanInput.subject,
      hasSourcePaper: Boolean(cleanInput.sourcePaperId || fetchedSourcePaper),
      customTitle: cleanInput.paperTitle,
      sourcePaper: fetchedSourcePaper,
      questionPaperFileName: cleanInput.questionPaperFileName,
      uploadedPagesCount: Array.isArray(cleanInput.answerScriptImages) ? cleanInput.answerScriptImages.length : 1
    });

    if (!reconciled.ok) {
      if (reconciled.zeroAttempted) {
        const err = new Error(reconciled.error || ZERO_ATTEMPTED_ERROR_MESSAGE);
        err.code = 'ZERO_ATTEMPTED_QUESTIONS';
        err.errorCode = 'ZERO_ATTEMPTED_QUESTIONS';
        err.detail = '0 matching attempted answers detected on uploaded pages';
        err.statusCode = 422;
        err.zeroAttempted = true;
        throw err;
      }
      lastStatus = 502;
      lastErrorCode = 'GEMINI_BAD_JSON';
      lastDetail = sanitizeDiagnosticDetail(
        `${model} schema invalid (${reconciled.error || 'invalid evaluation shape'})`,
        env
      );
      console.error(`[ai-evaluate] ${lastErrorCode} on ${model}: ${lastDetail}`);
      if (idx < models.length - 1) continue;
      break;
    }

    return {
      evaluation: reconciled.evaluation,
      modelUsed: model
    };
  }

  const finalErrorCode = lastErrorCode || 'GEMINI_503';
  const finalDetail = sanitizeDiagnosticDetail(
    lastDetail || `All ${models.length} fallback models failed (last status ${lastStatus || 503})`,
    env
  );
  const exhaustedErr = new Error(finalDetail);
  exhaustedErr.errorCode = finalErrorCode;
  exhaustedErr.code = finalErrorCode;
  exhaustedErr.detail = finalDetail;
  exhaustedErr.statusCode = (finalErrorCode === 'GEMINI_TRUNCATED' || finalErrorCode === 'GEMINI_BAD_JSON') ? 502 : 503;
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
      { error: 'Combined image payload exceeds the 7.5 MB limit. Please compress or upload fewer pages.' },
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

  // 5. Consume free daily quota or paid Starter Pack eval_credit atomically (returns single-use deductionId for BOTH)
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
        billingSource: 'none',
        quota: quotaResult
      },
      429,
      extraHeaders
    );
  }

  const billingSource = quotaResult.source === 'paid' ? 'paid' : 'free';
  const deductionId = quotaResult.deductionId || null;

  // 6. Multimodal Gemini Evaluation + Auto-Refund on ANY Error (BOTH 'free' & 'paid') + Refreshed Quota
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
    let refundOk = false;
    if (deductionId) {
      refundOk = await refundPaidAiCredit(deductionId, accessToken, sbConfig, fetchImpl);
      if (refundOk) {
        if (billingSource === 'paid') {
          quotaResult = {
            ...quotaResult,
            allowed: true,
            evalCredits: (quotaResult.evalCredits || 0) + 1,
            retryAfterSeconds: 0
          };
        } else {
          const nextUsed = Math.max(0, (quotaResult.used || 1) - 1);
          const limit = quotaResult.limit || DAILY_EVAL_LIMIT;
          quotaResult = {
            ...quotaResult,
            allowed: true,
            used: nextUsed,
            remaining: Math.min(limit, Math.max(0, limit - nextUsed)),
            retryAfterSeconds: 0
          };
        }
      }
    }

    // Best-effort live quota refresh from get_ai_eval_quota
    quotaResult = await refreshEvalQuotaBestEffort(quotaResult, accessToken, sbConfig, fetchImpl);

    if (evalErr && evalErr.code === 'ZERO_ATTEMPTED_QUESTIONS') {
      return jsonResponse(
        {
          error: ZERO_ATTEMPTED_ERROR_MESSAGE,
          errorCode: 'ZERO_ATTEMPTED_QUESTIONS',
          code: 'ZERO_ATTEMPTED_QUESTIONS',
          detail: '0 readable attempted answers matched this question paper',
          refunded: Boolean(refundOk),
          creditRefunded: Boolean(refundOk),
          billingSource,
          quota: quotaResult
        },
        422
      );
    }

    const status = evalErr && Number.isInteger(evalErr.statusCode) ? evalErr.statusCode : 502;
    const errorCode = (evalErr && (evalErr.errorCode || evalErr.code)) || 'GEMINI_503';
    const safeDetail = sanitizeDiagnosticDetail(
      (evalErr && (evalErr.detail || evalErr.message)) || 'Upstream evaluation error',
      env
    );

    let safeError = 'AI script evaluator is temporarily busy. Please try again in a moment.';
    if (errorCode === 'GEMINI_429') {
      safeError = 'AI vision quota is experiencing high traffic right now. Please wait 20\u201330 seconds and tap Evaluate Answer Script to retry.';
    } else if (errorCode === 'GEMINI_TRUNCATED') {
      safeError = 'The AI response hit the output length limit on this large script. Please retry or check Section A and Section B separately.';
    } else if (errorCode === 'GEMINI_BAD_JSON') {
      safeError = 'The AI returned an incomplete evaluation report. Please try evaluating again.';
    } else if (errorCode === 'GEMINI_TIMEOUT') {
      safeError = 'The AI vision request timed out on this upload. Please retry in a moment.';
    } else if (errorCode === 'GEMINI_404') {
      safeError = 'Configured AI vision model was unavailable. Please retry shortly.';
    }

    return jsonResponse(
      {
        error: safeError,
        errorCode,
        code: errorCode,
        detail: safeDetail,
        refunded: Boolean(refundOk),
        creditRefunded: Boolean(refundOk),
        billingSource,
        quota: quotaResult
      },
      status
    );
  }

  const report = evaluated.evaluation;
  const secA = report.sectionBreakdown && report.sectionBreakdown.sectionA;
  const secB = report.sectionBreakdown && report.sectionBreakdown.sectionB;

  // 7. Persist ONLY the structured text JSON report (ZERO raw images / ZERO base64; null for unattempted sections)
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
        section_a_awarded: secA && secA.attemptedCount > 0 ? secA.awarded : null,
        section_a_max: secA && secA.attemptedCount > 0 ? secA.max : null,
        section_b_awarded: secB && secB.attemptedCount > 0 ? secB.awarded : null,
        section_b_max: secB && secB.attemptedCount > 0 ? secB.max : null,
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

  // Finalize single-use deduction token after save completes (applies to BOTH 'eval_free' and 'eval')
  if (deductionId) {
    await finalizePaidAiCredit(deductionId, accessToken, sbConfig, fetchImpl);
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
