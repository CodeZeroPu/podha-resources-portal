/**
 * Cloudflare Pages Function: GET & POST /api/ai-paper
 * Signed-in-exclusive CISCE Class X Auto Test Paper Generator
 *
 * Security & Quota Invariants:
 *  1. Requires verified Supabase Bearer JWT (checked server-side via /auth/v1/user).
 *  2. Shared & personal cache lookups (forceFresh !== true) are UNLIMITED (0 quota, 0 cooldown).
 *  3. Fresh generation enforces atomic IST quotas via SECURITY DEFINER RPC consume_ai_paper_quota:
 *     - 3 fresh papers / user / day (resets midnight IST)
 *     - 1 fresh 80-mark full board paper / user / day
 *     - 20-second cooldown between fresh generations per user
 *     - 300 fresh papers / day site-wide global circuit breaker
 *  4. Calls Gemini REST API across ordered model fallbacks on 404/503 with ONLY
 *     generationConfig: { responseMimeType: 'application/json' }.
 *  5. Strictly validates CISCE JSON schema before persisting to public.ai_generated_papers.
 */

import {
  jsonResponse,
  resolveSafeSupabaseConfig,
  sanitizeErrorMessage
} from '../_shared.js';

export const DAILY_FRESH_LIMIT = 3;
export const DAILY_FULL_80_LIMIT = 1;
export const GLOBAL_DAILY_LIMIT = 300;
export const COOLDOWN_SECONDS = 20;

export const ALLOWED_MARKS = Object.freeze([20, 40, 80]);
export const ALLOWED_DIFFICULTIES = Object.freeze(['board', 'competency', 'tough_prelim']);
export const MAX_CHAPTERS_PER_PAPER = 15;
export const MAX_POST_BODY_BYTES = 32 * 1024;
export const PAPER_MAX_OUTPUT_TOKENS_80 = 6144;
export const PAPER_MAX_OUTPUT_TOKENS_COMPACT = 4096;

export const DEFAULT_GEMINI_MODELS = Object.freeze([
  'gemini-3.5-flash-lite',
  'gemini-3.8-flash',
  'gemini-3.6-flash'
]);

const SIGN_IN_REQUIRED_ERROR = 'Sign in required to use the CISCE Test Paper Generator.';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanControlChars(value) {
  return String(value || '')
    .replace(/[\u0000-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function resolveGeminiModelChain(env = {}) {
  const custom = cleanControlChars(env && env.GEMINI_MODEL);
  const candidates = [custom, ...DEFAULT_GEMINI_MODELS].filter(Boolean);
  return Array.from(new Set(candidates));
}

export function resolveSupabaseBackendConfig(env = {}) {
  const rawAnonKey = String(
    (env && (env.SUPABASE_ANON_KEY || env.SUPABASE_PUBLISHABLE_KEY)) || ''
  ).trim();
  const safe = resolveSafeSupabaseConfig({
    SUPABASE_URL: env && env.SUPABASE_URL,
    SUPABASE_PUBLISHABLE_KEY: rawAnonKey
  });
  if (!safe.supabaseEnabled || !safe.supabaseUrl || !safe.supabasePublishableKey) {
    return null;
  }
  return {
    supabaseUrl: safe.supabaseUrl,
    supabaseAnonKey: safe.supabasePublishableKey
  };
}

export function extractBearerToken(request) {
  const header = String((request && request.headers && request.headers.get('authorization')) || '').trim();
  if (!header) return null;
  const match = header.match(/^Bearer\s+([^\s]+)$/i);
  if (!match || !match[1]) return null;
  const token = match[1].trim();
  if (token.length < 16 || token.length > 8192) return null;
  return token;
}

export function buildAiPaperCacheKey({ subject, chapters, marks, difficulty }) {
  const normSubject = cleanControlChars(subject).toLowerCase();
  const normChapters = Array.from(
    new Set(
      (Array.isArray(chapters) ? chapters : [])
        .map(ch => cleanControlChars(ch).toLowerCase())
        .filter(Boolean)
    )
  ).sort();
  const normMarks = Number(marks);
  const normDifficulty = cleanControlChars(difficulty).toLowerCase();
  return `${normSubject}|${normChapters.join(',')}|${normMarks}|${normDifficulty}`;
}

export function validateAiPaperRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }

  const subject = cleanControlChars(body.subject).slice(0, 80);
  if (subject.length < 2) {
    return { ok: false, error: 'Please select a valid ICSE subject.' };
  }

  if (!Array.isArray(body.chapters) || body.chapters.length === 0) {
    return { ok: false, error: 'Please select at least 1 chapter.' };
  }

  const seenLower = new Set();
  const chapters = [];
  for (const rawCh of body.chapters) {
    if (typeof rawCh !== 'string') continue;
    const cleaned = cleanControlChars(rawCh).slice(0, 120);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (!seenLower.has(key)) {
      seenLower.add(key);
      chapters.push(cleaned);
    }
  }

  if (chapters.length === 0) {
    return { ok: false, error: 'Please select at least 1 valid chapter.' };
  }
  if (chapters.length > MAX_CHAPTERS_PER_PAPER) {
    return { ok: false, error: `Please select at most ${MAX_CHAPTERS_PER_PAPER} chapters per paper.` };
  }

  const marks = Number(body.marks);
  if (!Number.isInteger(marks) || !ALLOWED_MARKS.includes(marks)) {
    return { ok: false, error: 'Paper marks must be 20, 40, or 80.' };
  }

  const difficulty = cleanControlChars(body.difficulty).toLowerCase();
  if (!ALLOWED_DIFFICULTIES.includes(difficulty)) {
    return { ok: false, error: 'Difficulty must be board, competency, or tough_prelim.' };
  }

  const forceFresh = body.forceFresh === true;

  const excludePaperIds = Array.isArray(body.excludePaperIds)
    ? body.excludePaperIds
        .filter(id => typeof id === 'string' && UUID_RE.test(id.trim()))
        .slice(0, 20)
        .map(id => id.trim().toLowerCase())
    : [];

  return {
    ok: true,
    value: {
      subject,
      chapters,
      marks,
      difficulty,
      forceFresh,
      excludePaperIds
    }
  };
}

export function normalizeQuotaPayload(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const limit = Number.isFinite(Number(src.limit)) && Number(src.limit) > 0
    ? Math.floor(Number(src.limit))
    : DAILY_FRESH_LIMIT;
  const used = Number.isFinite(Number(src.used)) && Number(src.used) >= 0
    ? Math.floor(Number(src.used))
    : 0;
  const remaining = Number.isFinite(Number(src.remaining)) && Number(src.remaining) >= 0
    ? Math.floor(Number(src.remaining))
    : Math.max(0, limit - used);

  const fullLimit = Number.isFinite(Number(src.fullLimit)) && Number(src.fullLimit) > 0
    ? Math.floor(Number(src.fullLimit))
    : DAILY_FULL_80_LIMIT;
  const fullUsed = Number.isFinite(Number(src.fullUsed)) && Number(src.fullUsed) >= 0
    ? Math.floor(Number(src.fullUsed))
    : 0;
  const fullRemaining = Number.isFinite(Number(src.fullRemaining)) && Number(src.fullRemaining) >= 0
    ? Math.floor(Number(src.fullRemaining))
    : Math.max(0, fullLimit - fullUsed);

  const retryAfterSeconds = Number.isFinite(Number(src.retryAfterSeconds)) && Number(src.retryAfterSeconds) > 0
    ? Math.ceil(Number(src.retryAfterSeconds))
    : 0;

  const globalLimit = Number.isFinite(Number(src.globalLimit)) && Number(src.globalLimit) > 0
    ? Math.floor(Number(src.globalLimit))
    : GLOBAL_DAILY_LIMIT;
  const globalUsed = Number.isFinite(Number(src.globalUsed)) && Number(src.globalUsed) >= 0
    ? Math.floor(Number(src.globalUsed))
    : 0;
  const globalExhausted = typeof src.globalExhausted === 'boolean'
    ? src.globalExhausted
    : globalUsed >= globalLimit;

  const reason = typeof src.reason === 'string' && src.reason.trim()
    ? src.reason.trim()
    : 'ok';

  const allowed = typeof src.allowed === 'boolean'
    ? src.allowed
    : (remaining > 0 && !globalExhausted && retryAfterSeconds === 0);

  const paperCredits = Number.isFinite(Number(src.paperCredits)) && Number(src.paperCredits) >= 0
    ? Math.floor(Number(src.paperCredits))
    : 0;
  const evalCredits = Number.isFinite(Number(src.evalCredits)) && Number(src.evalCredits) >= 0
    ? Math.floor(Number(src.evalCredits))
    : 0;

  return {
    allowed,
    reason,
    used,
    remaining,
    limit,
    fullUsed,
    fullRemaining,
    fullLimit,
    retryAfterSeconds,
    globalUsed,
    globalLimit,
    globalExhausted,
    paperCredits,
    evalCredits,
    usageDate: typeof src.usageDate === 'string' ? src.usageDate : null
  };
}

export function buildQuotaExceededMessage(quota, requestedMarks) {
  if (quota.reason === 'cooldown' || quota.retryAfterSeconds > 0) {
    const secs = Math.max(1, quota.retryAfterSeconds || COOLDOWN_SECONDS);
    return `Please wait ${secs}s before generating another fresh paper (20-second cooldown). Cached topic sets remain unlimited!`;
  }
  if (quota.reason === 'global_cap' || quota.globalExhausted) {
    return "Today's free site-wide AI pool (300 fresh papers/day) is full — resets at midnight IST. Cached topic sets remain unlimited!";
  }
  if (quota.reason === 'full_paper_limit' || (requestedMarks === 80 && quota.fullRemaining <= 0 && quota.remaining > 0)) {
    return 'Daily limit of 1 fresh 80-mark full board paper reached — resets at midnight IST. 20/40-mark fresh slots and cached 80-mark sets remain open!';
  }
  return `Daily limit of ${quota.limit} fresh papers reached — resets at midnight IST. Cached topic sets remain unlimited!`;
}

function getDefaultDurationForMarks(marks) {
  if (marks === 20) return 45;
  if (marks === 40) return 75;
  return 120;
}

export function buildCiscePaperPrompt({ subject, chapters, marks, difficulty }) {
  const durationMinutes = getDefaultDurationForMarks(marks);
  const difficultyDirectives = {
    board: 'Authentic CISCE ICSE Class X Board Examination standard: balanced recall, application, structured reasoning, and crisp numericals/definitions.',
    competency: 'CISCE 2026-27 Analytical & Competency-Focused Paper: emphasize assertion-reason MCQs, real-world scenario application, diagram/data interpretation, and multi-step conceptual "Why/How" questions strictly within ICSE Class X scope.',
    tough_prelim: 'Top ICSE School Prelim Standard (Cathedral / Campion / La Martiniere / St. Xavier style): rigorous, high-discrimination traps, multi-concept synthesis, tricky numericals/derivations, and precise marking-point demands — yet 100% within the official CISCE Class X syllabus.'
  };

  let structureSpec = '';
  if (marks === 20) {
    structureSpec = [
      '- maxMarks: 20, durationMinutes: 45.',
      '- Section A (10 Marks — "Attempt all questions from this Section"):',
      '  * Question 1 (5 Marks, type: "mcq", stem: "Choose the correct answers to the questions from the given options."): EXACTLY 5 subparts (i) to (v), 1 mark each, each with 4 options ["(a) ...", "(b) ...", "(c) ...", "(d) ..."].',
      '  * Question 2 (5 Marks, type: "short", stem: "Answer the following short questions:"): 2 or 3 subparts totaling 5 marks (e.g. [2] + [3] or [1] + [2] + [2]).',
      '- Section B (10 Marks — "Attempt all questions from this Section"):',
      '  * Question 3 (5 Marks, type: "structured") and Question 4 (5 Marks, type: "structured"), each divided into 2 subparts [2] + [3] = 5 marks.'
    ].join('\n');
  } else if (marks === 40) {
    structureSpec = [
      '- maxMarks: 40, durationMinutes: 75.',
      '- Section A (20 Marks — "Attempt all questions from this Section"):',
      '  * Question 1 (10 Marks, type: "mcq", stem: "Choose the correct answers to the questions from the given options."): EXACTLY 10 subparts (i) to (x), 1 mark each, each with 4 options ["(a) ...", "(b) ...", "(c) ...", "(d) ..."].',
      '  * Question 2 (10 Marks, type: "short", stem: "Answer the following questions briefly:"): 5 subparts (i) to (v), 2 marks each.',
      '- Section B (20 Marks — "Attempt any two questions from this Section"):',
      '  * Include 3 structured questions: Question 3, Question 4, and Question 5 (10 Marks each, type: "structured").',
      '  * Each 10-mark structured question MUST have 3 subparts (i), (ii), (iii) carrying [3], [3], and [4] marks respectively.'
    ].join('\n');
  } else {
    structureSpec = [
      '- maxMarks: 80, durationMinutes: 120.',
      '- Section A (40 Marks — "Attempt all questions from this Section"):',
      '  * Question 1 (15 Marks, type: "mcq", stem: "Choose the correct answers to the questions from the given options."): EXACTLY 15 subparts (i) to (xv), 1 mark each, each with 4 options ["(a) ...", "(b) ...", "(c) ...", "(d) ..."].',
      '  * Question 2 (15 Marks, type: "short", stem: "Answer the following questions:"): subparts (i) to (vi) or (i) to (v) totaling EXACTLY 15 marks (e.g. [3] + [3] + [3] + [3] + [3] or [3] + [2] + [2] + [2] + [3] + [3]).',
      '  * Question 3 (10 Marks, type: "short", stem: "Answer the following short questions:"): 5 subparts (i) to (v), 2 marks each.',
      '- Section B (40 Marks — "Attempt any four questions from this Section"):',
      '  * Include 6 structured questions: Question 4 through Question 9 (10 Marks each, type: "structured").',
      '  * Each 10-mark structured question MUST have 3 subparts (i), (ii), (iii) carrying [3], [3], and [4] marks respectively.'
    ].join('\n');
  }

  return [
    'You are a Senior CISCE (ICSE Class X) Chief Examiner setting an official 2026-27 ICSE Class 10 Practice Examination Paper.',
    '',
    `SUBJECT: ${subject}`,
    `SELECTED ICSE CLASS X CHAPTERS (STRICT SCOPE): ${chapters.join('; ')}`,
    `MAXIMUM MARKS: ${marks}`,
    `DURATION MINUTES: ${durationMinutes}`,
    `DIFFICULTY PROFILE (${difficulty}): ${difficultyDirectives[difficulty]}`,
    '',
    'NON-NEGOTIABLE SYLLABUS, NOTATION & FORMATTING RULES:',
    '1. Ask questions STRICTLY from the listed ICSE Class X chapters above. Zero CBSE-only terminology and zero Class XI/XII out-of-syllabus formulas or topics.',
    '2. Every subpart MUST include a complete, unambiguous "prompt", exact integer "marks", and a detailed "markingScheme" listing the exact CISCE answer, key value points, formula/working steps, or Java code/output as awarded by CISCE examiners.',
    '3. For MCQ subparts, include "options" as an array of 4 distinct choices formatted ["(a) ...", "(b) ...", "(c) ...", "(d) ..."]. Omit "options" (or leave undefined) on non-MCQ subparts.',
    '4. CRISP UNICODE SCIENCE & MATH NOTATION (MANDATORY):',
    '   - Always format chemical formulas, radicals, and ions using real Unicode subscripts and superscripts: e.g., H₂O, H₂SO₄, HNO₃, HCl, NH₃, NH₄⁺, H₃O⁺, OH⁻, Cu²⁺, Fe²⁺, Fe³⁺, Zn²⁺, Pb²⁺, SO₄²⁻, CO₃²⁻, NO₃⁻, X₂O₃, Al₂O₃, CH₃COOH, C₂H₅OH.',
    '   - NEVER write raw ASCII chemical formulas or charges like "X2O3", "H2SO4", "NH4+", "Cu2+", or "SO42-".',
    '   - Always format mathematical powers, scientific notation, physics units, angles, and reaction arrows using crisp Unicode symbols: e.g., x², x³, 10⁻³, 10⁶, cm², m³, m s⁻¹, m s⁻², °C, °, Ω, μ, π, θ, √, ≤, ≥, ≠, ±, ×, ÷, →, ⇌ (never raw LaTeX backslashes like \\frac or \\rightarrow; keep Java code identifiers valid ASCII only inside Java code snippets).',
    '5. NO DUPLICATE MARK TOTALS: Do NOT repeat section or paper mark counts inside "generalInstructions" or "section.subtitle". Each section\'s "name" MUST be just "Section A" or "Section B", and "subtitle" MUST be pure attempt instructions such as "Attempt all questions from this Section" or "Attempt any four questions from this Section" (NEVER append "(40 Marks)" or "[40 Marks]" to "name" or "subtitle").',
    '',
    'REQUIRED CISCE PAPER STRUCTURE:',
    structureSpec,
    '',
    'OUTPUT FORMAT — Return ONLY a single valid JSON object matching this exact schema (no markdown fences, no commentary):',
    '{',
    `  "title": "ICSE Class X — ${subject} Practice Paper",`,
    `  "subject": ${JSON.stringify(subject)},`,
    `  "chapters": ${JSON.stringify(chapters)},`,
    `  "maxMarks": ${marks},`,
    `  "durationMinutes": ${durationMinutes},`,
    `  "difficulty": ${JSON.stringify(difficulty)},`,
    '  "generalInstructions": [',
    '    "Answers to this Paper must be written on the paper provided separately.",',
    '    "You will not be allowed to write during the first 15 minutes. This time is to be spent in reading the question paper.",',
    '    "The time given at the head of this Paper is the time allowed for writing the answers.",',
    '    "The intended marks for questions or parts of questions are given in brackets [ ]."',
    '  ],',
    '  "sections": [',
    '    {',
    '      "name": "Section A",',
    '      "subtitle": "Attempt all questions from this Section",',
    '      "marks": 20,',
    '      "questions": [',
    '        {',
    '          "number": "Question 1",',
    '          "marks": 5,',
    '          "type": "mcq",',
    '          "stem": "Choose the correct option:",',
    '          "subparts": [',
    '            {',
    '              "label": "(i)",',
    '              "marks": 1,',
    '              "prompt": "...",',
    '              "options": ["(a) ...", "(b) ...", "(c) ...", "(d) ..."],',
    '              "markingScheme": "Correct option: (b). Step-by-step CISCE marking point..."',
    '            }',
    '          ]',
    '        }',
    '      ]',
    '    }',
    '  ]',
    '}'
  ].join('\n');
}

export function extractJsonFromModelText(rawText) {
  if (typeof rawText !== 'string') return null;
  let trimmed = rawText.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('```')) {
    trimmed = trimmed
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/i, '')
      .trim();
  }

  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      try {
        return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

/**
 * Strictly validates and sanitizes a generated CISCE paper object against the required schema.
 */
export function validateGeneratedPaperSchema(rawPaper, context = {}) {
  if (!rawPaper || typeof rawPaper !== 'object' || Array.isArray(rawPaper)) {
    return { ok: false, error: 'Paper payload is not a JSON object.' };
  }

  const title = cleanControlChars(rawPaper.title).slice(0, 220);
  if (title.length < 4) {
    return { ok: false, error: 'Paper is missing a valid title.' };
  }

  const subject = cleanControlChars(rawPaper.subject || context.fallbackSubject).slice(0, 100);
  if (subject.length < 2) {
    return { ok: false, error: 'Paper is missing a valid subject.' };
  }

  const rawChapters = Array.isArray(rawPaper.chapters) && rawPaper.chapters.length > 0
    ? rawPaper.chapters
    : (Array.isArray(context.fallbackChapters) ? context.fallbackChapters : []);
  const chapters = rawChapters
    .filter(c => typeof c === 'string')
    .map(c => cleanControlChars(c).slice(0, 120))
    .filter(Boolean)
    .slice(0, MAX_CHAPTERS_PER_PAPER);
  if (chapters.length === 0) {
    return { ok: false, error: 'Paper is missing chapters array.' };
  }

  const maxMarks = Number(rawPaper.maxMarks);
  if (!Number.isInteger(maxMarks) || !ALLOWED_MARKS.includes(maxMarks)) {
    return { ok: false, error: 'Paper maxMarks must be 20, 40, or 80.' };
  }
  if (context.expectedMarks && maxMarks !== Number(context.expectedMarks)) {
    return { ok: false, error: `Paper maxMarks (${maxMarks}) did not match requested marks (${context.expectedMarks}).` };
  }

  const rawDuration = Number(rawPaper.durationMinutes);
  const durationMinutes = Number.isFinite(rawDuration) && rawDuration >= 15 && rawDuration <= 240
    ? Math.round(rawDuration)
    : getDefaultDurationForMarks(maxMarks);

  const rawDiff = cleanControlChars(rawPaper.difficulty || context.expectedDifficulty).toLowerCase();
  const difficulty = ALLOWED_DIFFICULTIES.includes(rawDiff)
    ? rawDiff
    : (ALLOWED_DIFFICULTIES.includes(context.expectedDifficulty) ? context.expectedDifficulty : 'board');

  if (!Array.isArray(rawPaper.generalInstructions) || rawPaper.generalInstructions.length === 0) {
    return { ok: false, error: 'Paper must contain generalInstructions.' };
  }
  const generalInstructions = rawPaper.generalInstructions
    .filter(item => typeof item === 'string')
    .map(item => cleanControlChars(item).slice(0, 360))
    .filter(Boolean)
    .slice(0, 12);
  if (generalInstructions.length === 0) {
    return { ok: false, error: 'Paper generalInstructions entries are empty.' };
  }

  if (!Array.isArray(rawPaper.sections) || rawPaper.sections.length === 0 || rawPaper.sections.length > 4) {
    return { ok: false, error: 'Paper must include 1 to 4 sections.' };
  }

  const sections = [];
  for (let sIdx = 0; sIdx < rawPaper.sections.length; sIdx++) {
    const rawSec = rawPaper.sections[sIdx];
    if (!rawSec || typeof rawSec !== 'object' || Array.isArray(rawSec)) {
      return { ok: false, error: `Section ${sIdx + 1} is invalid.` };
    }

    const secName = cleanControlChars(rawSec.name)
      .replace(/\s*[\(\[]\s*\d+\s*marks?\s*[\)\]]\s*/gi, '')
      .trim()
      .slice(0, 80);
    if (!secName) {
      return { ok: false, error: `Section ${sIdx + 1} is missing name.` };
    }
    const secSubtitle = cleanControlChars(rawSec.subtitle || 'Attempt questions as instructed')
      .replace(/\s*[\(\[]\s*\d+\s*marks?\s*[\)\]]\s*/gi, ' ')
      .replace(/\s*[-–—:]?\s*\d+\s*marks?\s*$/gi, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 180) || 'Attempt questions as instructed';
    const secMarks = Number(rawSec.marks);
    if (!Number.isFinite(secMarks) || secMarks <= 0 || secMarks > 100) {
      return { ok: false, error: `Section "${secName}" has invalid marks.` };
    }

    if (!Array.isArray(rawSec.questions) || rawSec.questions.length === 0 || rawSec.questions.length > 15) {
      return { ok: false, error: `Section "${secName}" must contain valid questions.` };
    }

    const questions = [];
    for (let qIdx = 0; qIdx < rawSec.questions.length; qIdx++) {
      const rawQ = rawSec.questions[qIdx];
      if (!rawQ || typeof rawQ !== 'object' || Array.isArray(rawQ)) {
        return { ok: false, error: `Question ${qIdx + 1} in "${secName}" is invalid.` };
      }

      const qNumber = cleanControlChars(rawQ.number || `Question ${qIdx + 1}`).slice(0, 50);
      const qMarks = Number(rawQ.marks);
      if (!Number.isFinite(qMarks) || qMarks <= 0 || qMarks > 40) {
        return { ok: false, error: `${qNumber} has invalid marks.` };
      }

      const qType = cleanControlChars(rawQ.type || 'structured').toLowerCase().slice(0, 32);
      const qStem = typeof rawQ.stem === 'string'
        ? String(rawQ.stem).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, 500)
        : '';

      if (!Array.isArray(rawQ.subparts) || rawQ.subparts.length === 0 || rawQ.subparts.length > 25) {
        return { ok: false, error: `${qNumber} must contain non-empty subparts.` };
      }

      const subparts = [];
      for (let spIdx = 0; spIdx < rawQ.subparts.length; spIdx++) {
        const rawSp = rawQ.subparts[spIdx];
        if (!rawSp || typeof rawSp !== 'object' || Array.isArray(rawSp)) {
          return { ok: false, error: `Subpart ${spIdx + 1} of ${qNumber} is invalid.` };
        }

        const label = cleanControlChars(rawSp.label || `(${spIdx + 1})`).slice(0, 24);
        const spMarks = Number(rawSp.marks);
        if (!Number.isFinite(spMarks) || spMarks <= 0 || spMarks > 25) {
          return { ok: false, error: `Subpart ${label} of ${qNumber} has invalid marks.` };
        }

        const prompt = typeof rawSp.prompt === 'string'
          ? String(rawSp.prompt).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, 2000)
          : '';
        if (!prompt) {
          return { ok: false, error: `Subpart ${label} of ${qNumber} is missing prompt.` };
        }

        const markingScheme = typeof rawSp.markingScheme === 'string'
          ? String(rawSp.markingScheme).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, 2500)
          : '';
        if (!markingScheme) {
          return { ok: false, error: `Subpart ${label} of ${qNumber} is missing markingScheme.` };
        }

        let options = undefined;
        if (Array.isArray(rawSp.options) && rawSp.options.length > 0) {
          const cleanedOpts = rawSp.options
            .filter(opt => typeof opt === 'string')
            .map(opt => cleanControlChars(opt).slice(0, 320))
            .filter(Boolean);
          if (cleanedOpts.length < 2 || cleanedOpts.length > 6) {
            return { ok: false, error: `Subpart ${label} of ${qNumber} has an invalid number of MCQ options.` };
          }
          options = cleanedOpts;
        } else if (qType === 'mcq') {
          return { ok: false, error: `MCQ subpart ${label} of ${qNumber} is missing options.` };
        }

        const cleanSubpart = {
          label,
          marks: spMarks,
          prompt,
          markingScheme
        };
        if (options) cleanSubpart.options = options;
        subparts.push(cleanSubpart);
      }

      questions.push({
        number: qNumber,
        marks: qMarks,
        type: qType,
        stem: qStem,
        subparts
      });
    }

    sections.push({
      name: secName,
      subtitle: secSubtitle,
      marks: secMarks,
      questions
    });
  }

  return {
    ok: true,
    paper: {
      title,
      subject,
      chapters,
      maxMarks,
      durationMinutes,
      difficulty,
      generalInstructions,
      sections
    }
  };
}

export async function verifySupabaseUser(accessToken, sbConfig, fetchImpl) {
  const res = await fetchImpl(`${sbConfig.supabaseUrl}/auth/v1/user`, {
    method: 'GET',
    headers: {
      apikey: sbConfig.supabaseAnonKey,
      Authorization: `Bearer ${accessToken}`,
      Accept: 'application/json'
    }
  });
  if (res.status !== 200) return null;
  const data = await res.json().catch(() => null);
  if (!data || typeof data.id !== 'string' || !UUID_RE.test(data.id)) {
    return null;
  }
  return { id: data.id };
}

export async function fetchUserAiWallet(accessToken, sbConfig, fetchImpl) {
  try {
    const res = await fetchImpl(`${sbConfig.supabaseUrl}/rest/v1/rpc/get_user_ai_wallet`, {
      method: 'POST',
      headers: {
        apikey: sbConfig.supabaseAnonKey,
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({})
    });
    if (!res.ok) {
      return { paperCredits: 0, evalCredits: 0, lifetimePapersPurchased: 0, lifetimeEvalsPurchased: 0, recentOrders: [] };
    }
    const raw = await res.json().catch(() => null);
    if (!raw || typeof raw !== 'object') {
      return { paperCredits: 0, evalCredits: 0, lifetimePapersPurchased: 0, lifetimeEvalsPurchased: 0, recentOrders: [] };
    }
    return {
      paperCredits: Math.max(0, Math.floor(Number(raw.paperCredits) || 0)),
      evalCredits: Math.max(0, Math.floor(Number(raw.evalCredits) || 0)),
      lifetimePapersPurchased: Math.max(0, Math.floor(Number(raw.lifetimePapersPurchased) || 0)),
      lifetimeEvalsPurchased: Math.max(0, Math.floor(Number(raw.lifetimeEvalsPurchased) || 0)),
      recentOrders: Array.isArray(raw.recentOrders) ? raw.recentOrders.slice(0, 5) : []
    };
  } catch {
    return { paperCredits: 0, evalCredits: 0, lifetimePapersPurchased: 0, lifetimeEvalsPurchased: 0, recentOrders: [] };
  }
}

async function tryConsumePaidPaperCredit(accessToken, sbConfig, fetchImpl) {
  try {
    const res = await fetchImpl(`${sbConfig.supabaseUrl}/rest/v1/rpc/consume_paid_paper_credit`, {
      method: 'POST',
      headers: {
        apikey: sbConfig.supabaseAnonKey,
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        p_cooldown_seconds: COOLDOWN_SECONDS
      })
    });
    if (!res.ok) return null;
    const data = await res.json().catch(() => null);
    if (!data || typeof data !== 'object') return null;
    return {
      allowed: Boolean(data.allowed),
      source: data.source === 'paid' ? 'paid' : 'none',
      reason: typeof data.reason === 'string' ? data.reason : 'no_credits',
      paperCredits: Math.max(0, Math.floor(Number(data.paperCredits) || 0)),
      evalCredits: Math.max(0, Math.floor(Number(data.evalCredits) || 0)),
      retryAfterSeconds: Math.max(0, Math.ceil(Number(data.retryAfterSeconds) || 0)),
      deductionId: typeof data.deductionId === 'string' && UUID_RE.test(data.deductionId) ? data.deductionId : null
    };
  } catch {
    return null;
  }
}

export async function refundPaidAiCredit(deductionId, accessToken, sbConfig, fetchImpl) {
  if (!deductionId || !UUID_RE.test(String(deductionId))) return false;
  try {
    const res = await fetchImpl(`${sbConfig.supabaseUrl}/rest/v1/rpc/refund_ai_credit`, {
      method: 'POST',
      headers: {
        apikey: sbConfig.supabaseAnonKey,
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ p_deduction_id: deductionId })
    });
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    return Boolean(data && data.refunded);
  } catch {
    return false;
  }
}

export async function finalizePaidAiCredit(deductionId, accessToken, sbConfig, fetchImpl) {
  if (!deductionId || !UUID_RE.test(String(deductionId))) return false;
  try {
    await fetchImpl(`${sbConfig.supabaseUrl}/rest/v1/rpc/finalize_ai_credit_deduction`, {
      method: 'POST',
      headers: {
        apikey: sbConfig.supabaseAnonKey,
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({ p_deduction_id: deductionId })
    });
    return true;
  } catch {
    return false;
  }
}

async function fetchReadOnlyQuota(accessToken, sbConfig, fetchImpl) {
  const res = await fetchImpl(`${sbConfig.supabaseUrl}/rest/v1/rpc/get_ai_paper_quota`, {
    method: 'POST',
    headers: {
      apikey: sbConfig.supabaseAnonKey,
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({
      p_daily_limit: DAILY_FRESH_LIMIT,
      p_full_limit: DAILY_FULL_80_LIMIT,
      p_global_limit: GLOBAL_DAILY_LIMIT,
      p_cooldown_seconds: COOLDOWN_SECONDS
    })
  });
  if (!res.ok) {
    return normalizeQuotaPayload(null);
  }
  const data = await res.json().catch(() => null);
  return normalizeQuotaPayload(data);
}

async function consumeFreshQuota(marks, accessToken, sbConfig, fetchImpl) {
  const res = await fetchImpl(`${sbConfig.supabaseUrl}/rest/v1/rpc/consume_ai_paper_quota`, {
    method: 'POST',
    headers: {
      apikey: sbConfig.supabaseAnonKey,
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({
      p_marks: marks,
      p_daily_limit: DAILY_FRESH_LIMIT,
      p_full_limit: DAILY_FULL_80_LIMIT,
      p_global_limit: GLOBAL_DAILY_LIMIT,
      p_cooldown_seconds: COOLDOWN_SECONDS
    })
  });

  if (!res.ok) {
    const errText = await res.text().catch(() => '');
    const err = new Error(sanitizeErrorMessage(errText || `Quota RPC returned HTTP ${res.status}`));
    err.statusCode = res.status;
    throw err;
  }

  const data = await res.json().catch(() => null);
  return normalizeQuotaPayload(data);
}

async function fetchUserRecentPapers(userId, accessToken, sbConfig, fetchImpl) {
  const query =
    `created_by=eq.${encodeURIComponent(userId)}` +
    `&select=id,cache_key,subject,chapters,marks,difficulty,paper_json,created_at` +
    `&order=created_at.desc&limit=10`;
  const res = await fetchImpl(`${sbConfig.supabaseUrl}/rest/v1/ai_generated_papers?${query}`, {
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

  const sanitized = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.id !== 'string') continue;
    const validated = validateGeneratedPaperSchema(row.paper_json);
    if (!validated.ok) continue;
    sanitized.push({
      id: row.id,
      subject: cleanControlChars(row.subject || validated.paper.subject).slice(0, 100),
      chapters: Array.isArray(row.chapters) ? row.chapters.slice(0, MAX_CHAPTERS_PER_PAPER) : validated.paper.chapters,
      marks: validated.paper.maxMarks,
      difficulty: validated.paper.difficulty,
      createdAt: typeof row.created_at === 'string' ? row.created_at : null,
      paper: validated.paper
    });
  }
  return sanitized;
}

async function lookupCachedPaper(cacheKey, expectedMarks, excludeIds, accessToken, sbConfig, fetchImpl) {
  const query =
    `cache_key=eq.${encodeURIComponent(cacheKey)}` +
    `&select=id,cache_key,subject,chapters,marks,difficulty,paper_json,created_at` +
    `&order=created_at.desc&limit=6`;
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
  if (!Array.isArray(rows) || rows.length === 0) return null;

  const excludeSet = new Set((excludeIds || []).map(id => String(id).toLowerCase()));
  const validCandidates = [];

  for (const row of rows) {
    if (!row || typeof row.id !== 'string') continue;
    const check = validateGeneratedPaperSchema(row.paper_json, { expectedMarks });
    if (check.ok) {
      validCandidates.push({ id: row.id, paper: check.paper, createdAt: row.created_at || null });
    }
  }

  if (validCandidates.length === 0) return null;
  const unseen = validCandidates.find(item => !excludeSet.has(item.id.toLowerCase()));
  return unseen || validCandidates[0];
}

async function insertGeneratedPaper(record, accessToken, sbConfig, fetchImpl) {
  const res = await fetchImpl(`${sbConfig.supabaseUrl}/rest/v1/ai_generated_papers`, {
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
    const err = new Error(sanitizeErrorMessage(errText || `Failed to persist paper (HTTP ${res.status})`));
    err.statusCode = res.status;
    throw err;
  }

  const rows = await res.json().catch(() => []);
  const inserted = Array.isArray(rows) && rows[0] ? rows[0] : null;
  return inserted && typeof inserted.id === 'string' ? inserted.id : null;
}

export async function generatePaperWithGeminiFallback(cleanInput, env = {}, fetchImpl = fetch, options = {}) {
  const usePaidKey = options && options.billingSource === 'paid';
  const apiKey = usePaidKey
    ? String((env && (env.GEMINI_PAID_API_KEY || env.GEMINI_API_KEY)) || '').trim()
    : String((env && env.GEMINI_API_KEY) || '').trim();
  if (!apiKey) {
    const err = new Error('AI paper generation is not configured on this server.');
    err.code = 'MISSING_GEMINI_KEY';
    throw err;
  }

  const models = resolveGeminiModelChain(env);
  const prompt = buildCiscePaperPrompt(cleanInput);
  const maxOutputTokens = cleanInput.marks === 80
    ? PAPER_MAX_OUTPUT_TOKENS_80
    : PAPER_MAX_OUTPUT_TOKENS_COMPACT;

  // CRITICAL: Send ONLY responseMimeType & maxOutputTokens in generationConfig (no temperature/topP/topK/candidateCount)
  const requestPayload = {
    contents: [
      {
        role: 'user',
        parts: [{ text: prompt }]
      }
    ],
    generationConfig: {
      responseMimeType: 'application/json',
      maxOutputTokens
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
      lastReason = sanitizeErrorMessage(netErr && netErr.message ? netErr.message : 'Network error');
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
        sanitizeErrorMessage(`Gemini generation failed with status ${res.status}${errBody ? `: ${errBody.slice(0, 160)}` : ''}`)
      );
      err.code = 'GEMINI_UPSTREAM_ERROR';
      err.statusCode = res.status === 429 ? 503 : 502;
      throw err;
    }

    const data = await res.json().catch(() => null);
    const parts =
      data &&
      Array.isArray(data.candidates) &&
      data.candidates[0] &&
      data.candidates[0].content &&
      Array.isArray(data.candidates[0].content.parts)
        ? data.candidates[0].content.parts
        : [];
    const combinedText = parts
      .map(p => (p && typeof p.text === 'string' ? p.text : ''))
      .join('')
      .trim();

    const parsedJson = extractJsonFromModelText(combinedText);
    if (!parsedJson) {
      const err = new Error('AI response could not be parsed as valid CISCE paper JSON.');
      err.code = 'INVALID_AI_JSON';
      err.statusCode = 502;
      throw err;
    }

    const validated = validateGeneratedPaperSchema(parsedJson, {
      expectedMarks: cleanInput.marks,
      expectedDifficulty: cleanInput.difficulty,
      fallbackSubject: cleanInput.subject,
      fallbackChapters: cleanInput.chapters
    });
    if (!validated.ok) {
      const err = new Error(`Generated paper failed schema validation: ${validated.error}`);
      err.code = 'INVALID_AI_SCHEMA';
      err.statusCode = 502;
      throw err;
    }

    return {
      paper: validated.paper,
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

/**
 * Shared Web Standard request handler used by both Cloudflare Pages Functions and local server.js.
 */
export async function handleAiPaperRequest(request, env = {}, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const method = String((request && request.method) || 'GET').toUpperCase();

  if (method !== 'GET' && method !== 'POST') {
    return jsonResponse(
      { error: 'Method not allowed. Use GET or POST.' },
      405,
      { Allow: 'GET, POST, OPTIONS' }
    );
  }

  // 1. Strict Bearer token extraction BEFORE any DB/AI work
  const accessToken = extractBearerToken(request);
  if (!accessToken) {
    return jsonResponse({ error: SIGN_IN_REQUIRED_ERROR }, 401);
  }

  const sbConfig = resolveSupabaseBackendConfig(env);
  if (!sbConfig) {
    return jsonResponse(
      { error: 'Supabase authentication is not configured on this host.' },
      503
    );
  }

  // 2. Server-side token verification against ${SUPABASE_URL}/auth/v1/user
  let verifiedUser = null;
  try {
    verifiedUser = await verifySupabaseUser(accessToken, sbConfig, fetchImpl);
  } catch {
    return jsonResponse(
      { error: 'Unable to reach authentication service. Please try again.' },
      502
    );
  }

  if (!verifiedUser) {
    return jsonResponse({ error: SIGN_IN_REQUIRED_ERROR }, 401);
  }

  // 3. GET /api/ai-paper -> { quota, paperCredits, evalCredits, wallet, recentPapers }
  if (method === 'GET') {
    try {
      const [quota, wallet, recentPapers] = await Promise.all([
        fetchReadOnlyQuota(accessToken, sbConfig, fetchImpl),
        fetchUserAiWallet(accessToken, sbConfig, fetchImpl),
        fetchUserRecentPapers(verifiedUser.id, accessToken, sbConfig, fetchImpl)
      ]);
      const enrichedQuota = {
        ...quota,
        paperCredits: wallet.paperCredits,
        evalCredits: wallet.evalCredits
      };
      return jsonResponse({
        ok: true,
        quota: enrichedQuota,
        paperCredits: wallet.paperCredits,
        evalCredits: wallet.evalCredits,
        wallet,
        recentPapers
      });
    } catch {
      return jsonResponse(
        { error: 'Failed to load AI paper quota and recent papers.' },
        502
      );
    }
  }

  // 4. POST /api/ai-paper -> Validate payload
  let rawText = '';
  try {
    rawText = await request.text();
  } catch {
    return jsonResponse({ error: 'Unable to read request body.' }, 400);
  }

  if (rawText.length > MAX_POST_BODY_BYTES) {
    return jsonResponse({ error: 'Request payload is too large.' }, 413);
  }

  let parsedBody = null;
  try {
    parsedBody = rawText ? JSON.parse(rawText) : null;
  } catch {
    return jsonResponse({ error: 'Invalid JSON payload.' }, 400);
  }

  const validation = validateAiPaperRequest(parsedBody);
  if (!validation.ok) {
    return jsonResponse({ error: validation.error }, 400);
  }

  const cleanInput = validation.value;
  const cacheKey = buildAiPaperCacheKey(cleanInput);

  // 5. Unlimited shared/personal cache lookup when !forceFresh (0 quota, 0 cooldown)
  if (!cleanInput.forceFresh) {
    try {
      const cachedHit = await lookupCachedPaper(
        cacheKey,
        cleanInput.marks,
        cleanInput.excludePaperIds,
        accessToken,
        sbConfig,
        fetchImpl
      );
      if (cachedHit) {
        const quota = await fetchReadOnlyQuota(accessToken, sbConfig, fetchImpl).catch(() =>
          normalizeQuotaPayload(null)
        );
        return jsonResponse({
          ok: true,
          paper: cachedHit.paper,
          cached: true,
          paperId: cachedHit.id,
          cacheKey,
          quota
        });
      }
    } catch {
      // Fall through to fresh generation if cache query encounters transient failure
    }
  }

  // 6. Verify GEMINI_API_KEY (or GEMINI_PAID_API_KEY) exists BEFORE consuming quota
  if (!String((env && (env.GEMINI_API_KEY || env.GEMINI_PAID_API_KEY)) || '').trim()) {
    return jsonResponse(
      { error: 'AI paper generation is not configured on this server yet.' },
      503
    );
  }

  // 7. Atomically check & consume daily free quota; if exhausted (and not on cooldown), fallback to Starter Pack paper_credits
  let quotaResult;
  let billingSource = 'free';
  let paidDeductionId = null;

  try {
    quotaResult = await consumeFreshQuota(cleanInput.marks, accessToken, sbConfig, fetchImpl);
  } catch {
    return jsonResponse(
      { error: 'Unable to verify daily AI paper quota. Ensure supabase/ai_paper_generator.sql has been applied.' },
      502
    );
  }

  if (!quotaResult.allowed && quotaResult.reason !== 'cooldown' && !(quotaResult.retryAfterSeconds > 0)) {
    const paidAttempt = await tryConsumePaidPaperCredit(accessToken, sbConfig, fetchImpl);
    if (paidAttempt && paidAttempt.allowed) {
      billingSource = 'paid';
      paidDeductionId = paidAttempt.deductionId;
      quotaResult = {
        ...quotaResult,
        allowed: true,
        reason: 'ok',
        paperCredits: paidAttempt.paperCredits,
        evalCredits: paidAttempt.evalCredits
      };
    } else if (paidAttempt && paidAttempt.reason === 'cooldown' && paidAttempt.retryAfterSeconds > 0) {
      quotaResult = {
        ...quotaResult,
        allowed: false,
        reason: 'cooldown',
        retryAfterSeconds: paidAttempt.retryAfterSeconds,
        paperCredits: paidAttempt.paperCredits,
        evalCredits: paidAttempt.evalCredits
      };
    }
  }

  if (!quotaResult.allowed) {
    const message = buildQuotaExceededMessage(quotaResult, cleanInput.marks);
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

  // 8. Generate paper via Gemini REST API with ordered model fallbacks + strict JSON validation
  let generated;
  try {
    generated = await generatePaperWithGeminiFallback(cleanInput, env, fetchImpl, { billingSource });
  } catch (genErr) {
    let creditRefunded = false;
    if (billingSource === 'paid' && paidDeductionId) {
      creditRefunded = await refundPaidAiCredit(paidDeductionId, accessToken, sbConfig, fetchImpl);
      if (creditRefunded) {
        quotaResult.paperCredits = (quotaResult.paperCredits || 0) + 1;
      }
    }
    const status = genErr && Number.isInteger(genErr.statusCode) ? genErr.statusCode : 502;
    const safeError =
      genErr && (genErr.code === 'INVALID_AI_JSON' || genErr.code === 'INVALID_AI_SCHEMA')
        ? 'The AI returned an incomplete paper structure. Please try generating again.'
        : 'AI paper generation service is temporarily busy. Please try again shortly.';
    return jsonResponse(
      {
        error: safeError,
        code: (genErr && genErr.code) || 'GENERATION_FAILED',
        creditRefunded,
        quota: quotaResult
      },
      status
    );
  }

  if (billingSource === 'paid' && paidDeductionId) {
    await finalizePaidAiCredit(paidDeductionId, accessToken, sbConfig, fetchImpl);
  }

  // 9. Persist validated paper to public.ai_generated_papers
  let paperId = null;
  try {
    paperId = await insertGeneratedPaper(
      {
        cache_key: cacheKey,
        subject: cleanInput.subject,
        chapters: cleanInput.chapters,
        marks: cleanInput.marks,
        difficulty: cleanInput.difficulty,
        paper_json: generated.paper,
        created_by: verifiedUser.id
      },
      accessToken,
      sbConfig,
      fetchImpl
    );
  } catch {
    // Even if cache persistence fails transiently, still deliver the generated paper to the student
    paperId = null;
  }

  return jsonResponse({
    ok: true,
    paper: generated.paper,
    cached: false,
    paperId,
    cacheKey,
    modelUsed: generated.modelUsed,
    billingSource,
    quota: quotaResult
  });
}

export async function onRequestGet(context) {
  return handleAiPaperRequest(context.request, context.env || {});
}

export async function onRequestPost(context) {
  return handleAiPaperRequest(context.request, context.env || {});
}
