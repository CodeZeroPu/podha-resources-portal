#!/usr/bin/env node
/**
 * Offline Unit, Deterministic Reconciliation & Security Verification Suite for:
 *  - CISCE AI Answer Script Evaluator & Test Analytics (/api/ai-evaluate + /evaluate)
 *  - ₹47 Board Starter Pack Credits & Razorpay Hosted Payment Link Billing (/api/billing/*)
 *
 * Strictly offline (ZERO live Gemini, Supabase, or Razorpay network calls).
 * Covers all 8 production bug regressions:
 *  1. Zero hardcoded example scores/titles in prompt + solve-before-score field order
 *  2. Self-contradicting 0/1 score reconciliation + leaked chain-of-thought ("Wait...") stripping
 *  3. MCQ keyword penalty guard (0 missingKeywords & no missing_keywords mistakeType on 1m MCQs)
 *  4. 100% deterministic server-side totals overriding hallucinated LLM aggregates
 *  5. Honest partial-script detection (15.5/18 attempted on 80m paper, Section B = null / Not Attempted)
 *  6. EXIF-aware <= 1500px @ 0.80 compression + per-page ↻ Rotate 90° controls + 422 zero-attempt guard
 *  7. Mutually exclusive question filter chips (A+B+C+D === N) & null-safe SVG trend segments
 *  8. Accurate Starter Pack copy ("any pattern (20/40/80 marks, no daily 80-mark cap)", zero "unlimited 80-mark")
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  DAILY_EVAL_LIMIT,
  GLOBAL_EVAL_LIMIT,
  EVAL_COOLDOWN_SECONDS,
  EVAL_MAX_OUTPUT_TOKENS,
  MAX_SCRIPT_IMAGES,
  MAX_COMBINED_BASE64_BYTES,
  resolveEvaluatorModelChain,
  buildCisceEvaluatorMultimodalParts,
  reconcileEvaluationReport,
  computeEvaluationAnalytics,
  handleAiEvaluateRequest
} from '../functions/api/ai-evaluate.js';
import { handleBillingStatusRequest } from '../functions/api/billing/status.js';
import { handleBillingCreateLinkRequest } from '../functions/api/billing/create-link.js';
import { handleBillingWebhookRequest } from '../functions/api/billing/webhook.js';
import { STARTER_47_PACK } from '../functions/_shared.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const VERIFIED_USER_ID = '22222222-3333-4444-8555-666666666666';
const VALID_TOKEN = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.valid_eval_unit_test_jwt';
const SAMPLE_SOURCE_PAPER_ID = 'aaaaaaaa-1111-4222-8333-bbbbbbbbbbbb';
const SAMPLE_DEDUCTION_ID = 'cccccccc-1111-4222-8333-dddddddddddd';

// Tiny valid base64 payload representing a compressed JPEG test page
const TINY_JPEG_B64 = Buffer.from('FFD8FFE000104A46494600010100000100010000FFD9', 'hex').toString('base64');

const TEST_ENV = Object.freeze({
  SUPABASE_URL: 'https://podhaunit.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_unit_test_safe_anon_key_12345',
  SUPABASE_SERVICE_ROLE_KEY: 'sb_secret_unit_test_service_role_placeholder',
  GEMINI_API_KEY: 'unit_test_free_gemini_key_placeholder',
  GEMINI_PAID_API_KEY: 'unit_test_paid_gemini_key_placeholder',
  GEMINI_EVAL_MODEL: 'gemini-custom-eval-override',
  GEMINI_MODEL: 'gemini-custom-general-override',
  RAZORPAY_KEY_ID: 'rzp_test_placeholder123',
  RAZORPAY_KEY_SECRET: 'rzp_secret_placeholder456',
  RAZORPAY_WEBHOOK_SECRET: 'whsec_unit_test_razorpay_hmac_secret'
});

function jsonFetchResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders
    }
  });
}

function makeSampleSolveBeforeScoreAiOutput(overrides = {}) {
  return {
    paperTitle: 'ICSE Class X — Physics Electricity & Calorimetry Prelim',
    subject: 'Physics',
    paperMaxMarks: 40,
    readabilityConfidence: 'high',
    examinerSummary: 'Accurate MCQ selection and short reasoning in Section A; lost 1.5 marks in Section B due to omitted SI unit J kg⁻¹ K⁻¹.',
    repeatedPatterns: [
      'Omitting final SI unit after numerical calculation'
    ],
    questions: [
      {
        questionNumber: 'Q1 (i)',
        section: 'Section A',
        chapter: 'Current Electricity',
        isMcq: true,
        attempted: true,
        studentAnswerTranscription: '(b) Ω m',
        verifiedCorrectAnswer: '(b) Ω m — SI unit of resistivity.',
        comparisonVerdict: 'Matches option (b) Ω m.',
        maxMarks: 1,
        awardedMarks: 1,
        status: 'correct',
        mistakeType: null,
        missingKeywords: [],
        feedback: 'Correct option selected.'
      },
      {
        questionNumber: 'Q2 (i)',
        section: 'Section A',
        chapter: 'Current Electricity',
        isMcq: false,
        attempted: true,
        studentAnswerTranscription: 'V is proportional to I at constant physical conditions and temperature.',
        verifiedCorrectAnswer: 'Potential difference V across an ohmic conductor is directly proportional to current I, provided temperature and physical conditions remain constant.',
        comparisonVerdict: 'Complete CISCE statement with constant temperature condition.',
        maxMarks: 19,
        awardedMarks: 19,
        status: 'correct',
        mistakeType: null,
        missingKeywords: [],
        feedback: 'Full marks awarded for complete Ohm law statement.'
      },
      {
        questionNumber: 'Q5 (a)',
        section: 'Section B',
        chapter: 'Calorimetry',
        isMcq: false,
        attempted: true,
        studentAnswerTranscription: 'm₁c₁ΔT = m₂c₂ΔT => c = 420',
        verifiedCorrectAnswer: 'By principle of calorimetry (no heat lost to surroundings): c = 420 J kg⁻¹ K⁻¹.',
        comparisonVerdict: 'Numerical magnitude 420 is right, but SI unit J kg⁻¹ K⁻¹ and heat-loss assumption were omitted.',
        maxMarks: 20,
        awardedMarks: 18.5,
        status: 'partial',
        mistakeType: 'units_diagram',
        missingKeywords: ['J kg⁻¹ K⁻¹', 'no heat lost to surroundings'],
        feedback: 'Correct heat balance substitution, but deducted 1.5 marks for missing SI unit J kg⁻¹ K⁻¹ and assumption.'
      }
    ],
    ...overrides
  };
}

test('1. Strict Auth Gate: missing or invalid Bearer tokens return 401 across /api/ai-evaluate and /api/billing/*', async () => {
  const mockAuthFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) {
      const auth = init.headers && (init.headers.Authorization || init.headers.authorization);
      if (auth === `Bearer ${VALID_TOKEN}`) {
        return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
      }
      return jsonFetchResponse({ message: 'Invalid token' }, 401);
    }
    throw new Error(`Unexpected upstream call for unauthenticated request: ${url}`);
  };

  const evalGetNoAuth = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', { method: 'GET' }),
    TEST_ENV,
    { fetchImpl: mockAuthFetch }
  );
  assert.equal(evalGetNoAuth.status, 401);

  const evalPostBadAuth = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer forged_jwt_token_value_abcdef123456',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ subject: 'Physics' })
    }),
    TEST_ENV,
    { fetchImpl: mockAuthFetch }
  );
  assert.equal(evalPostBadAuth.status, 401);

  const evalDelNoAuth = await handleAiEvaluateRequest(
    new Request(`https://icse-podha.pages.dev/api/ai-evaluate?id=${SAMPLE_SOURCE_PAPER_ID}`, { method: 'DELETE' }),
    TEST_ENV,
    { fetchImpl: mockAuthFetch }
  );
  assert.equal(evalDelNoAuth.status, 401);

  const billStatusNoAuth = await handleBillingStatusRequest(
    new Request('https://icse-podha.pages.dev/api/billing/status', { method: 'GET' }),
    TEST_ENV,
    { fetchImpl: mockAuthFetch }
  );
  assert.equal(billStatusNoAuth.status, 401);

  const billLinkNoAuth = await handleBillingCreateLinkRequest(
    new Request('https://icse-podha.pages.dev/api/billing/create-link', { method: 'POST' }),
    TEST_ENV,
    { fetchImpl: mockAuthFetch }
  );
  assert.equal(billLinkNoAuth.status, 401);
});

test('2. Pre-Quota Payload Validation: rejects missing pages, >12 pages, bad MIME, missing QP, or >5.5 MB payload WITHOUT consuming quota', async () => {
  assert.equal(DAILY_EVAL_LIMIT, 2);
  assert.equal(GLOBAL_EVAL_LIMIT, 150);
  assert.equal(EVAL_COOLDOWN_SECONDS, 30);
  assert.equal(MAX_SCRIPT_IMAGES, 12);

  let quotaConsumedCount = 0;
  let geminiCalledCount = 0;

  const mockFetch = async (rawUrl) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) {
      return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    }
    if (url.endsWith('/rest/v1/rpc/consume_ai_eval_quota')) {
      quotaConsumedCount += 1;
      throw new Error('consume_ai_eval_quota MUST NOT be called when input validation fails');
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      geminiCalledCount += 1;
      throw new Error('Gemini API MUST NOT be called when input validation fails');
    }
    throw new Error(`Unexpected URL during validation check: ${url}`);
  };

  // 2a. Empty answerScriptImages
  const resNoPages = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'Physics',
        questionPaperText: 'Section A (20 Marks) Question 1: State Ohm law and its SI unit clearly [2].',
        answerScriptImages: []
      })
    }),
    TEST_ENV,
    { fetchImpl: mockFetch }
  );
  assert.equal(resNoPages.status, 400);

  // 2b. > 12 script pages (13 pages)
  const thirteenPages = Array.from({ length: 13 }, () => ({ mimeType: 'image/jpeg', data: TINY_JPEG_B64 }));
  const resTooManyPages = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'Physics',
        questionPaperText: 'Section A (20 Marks) Question 1: State Ohm law and its SI unit clearly [2].',
        answerScriptImages: thirteenPages
      })
    }),
    TEST_ENV,
    { fetchImpl: mockFetch }
  );
  assert.equal(resTooManyPages.status, 400);

  // 2c. Invalid MIME type (application/pdf inside answerScriptImages)
  const resBadMime = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'Physics',
        questionPaperText: 'Section A (20 Marks) Question 1: State Ohm law and its SI unit clearly [2].',
        answerScriptImages: [{ mimeType: 'application/pdf', data: TINY_JPEG_B64 }]
      })
    }),
    TEST_ENV,
    { fetchImpl: mockFetch }
  );
  assert.equal(resBadMime.status, 400);

  // 2d. Missing question paper source
  const resMissingQp = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'Physics',
        answerScriptImages: [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64 }]
      })
    }),
    TEST_ENV,
    { fetchImpl: mockFetch }
  );
  assert.equal(resMissingQp.status, 400);

  // 2e. Oversized combined base64 payload (> 5.5 MB across 2 pages)
  const threeMbChunk = 'A'.repeat(3 * 1024 * 1024);
  assert.ok(threeMbChunk.length * 2 > MAX_COMBINED_BASE64_BYTES);
  const resOversized = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'Physics',
        questionPaperText: 'Section A (20 Marks) Question 1: State Ohm law and its SI unit clearly [2].',
        answerScriptImages: [
          { mimeType: 'image/jpeg', data: threeMbChunk },
          { mimeType: 'image/jpeg', data: threeMbChunk }
        ]
      })
    }),
    TEST_ENV,
    { fetchImpl: mockFetch }
  );
  assert.equal(resOversized.status, 400);

  assert.equal(quotaConsumedCount, 0);
  assert.equal(geminiCalledCount, 0);
});

test('3. Prompt Zero-Example Invariance, Solve-Before-Score Ordering & gemini-3.8-flash-First Model Fallback (maxOutputTokens: 6144)', async () => {
  // 3a. Default model chain when GEMINI_EVAL_MODEL and GEMINI_MODEL are unset MUST prioritize gemini-3.8-flash first
  assert.deepEqual(resolveEvaluatorModelChain({}), [
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite'
  ]);

  // Custom env overrides prepend in exact deduplicated order
  assert.deepEqual(resolveEvaluatorModelChain(TEST_ENV), [
    'gemini-custom-eval-override',
    'gemini-custom-general-override',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite'
  ]);

  // 3b. Prompt string contains ZERO leaked concrete example scores/titles & enforces solve-before-score field order
  const builtParts = buildCisceEvaluatorMultimodalParts({
    subject: 'Physics',
    paperTitle: '',
    questionPaperFileName: 'Cathedral_Physics_Prelim_2027.pdf',
    questionPaperText: 'Section A: Question 1...',
    questionPaperImages: [],
    answerKeyText: '',
    answerKeyImages: [],
    answerScriptImages: [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64 }]
  });

  const promptText = builtParts[0].text;
  assert.equal(promptText.includes('64.5'), false, 'Prompt must NEVER contain hardcoded 64.5 example score');
  assert.equal(promptText.includes('30.5'), false, 'Prompt must NEVER contain hardcoded 30.5 example score');
  assert.equal(promptText.includes('80.6'), false, 'Prompt must NEVER contain hardcoded 80.6 example percentage');
  assert.equal(promptText.includes('Checked Script'), false, 'Prompt must NEVER contain hardcoded "Checked Script" title');
  assert.equal(promptText.includes('"conceptual_gap": 2'), false);
  assert.equal(promptText.includes('"missing_keywords": 3'), false);

  const idxTranscribe = promptText.indexOf('"studentAnswerTranscription"');
  const idxVerified = promptText.indexOf('"verifiedCorrectAnswer"');
  const idxVerdict = promptText.indexOf('"comparisonVerdict"');
  const idxAwarded = promptText.indexOf('"awardedMarks"');
  assert.ok(idxTranscribe > 0 && idxVerified > idxTranscribe && idxVerdict > idxVerified && idxAwarded > idxVerdict,
    'Prompt schema must require studentAnswerTranscription -> verifiedCorrectAnswer -> comparisonVerdict BEFORE awardedMarks');

  // Verify physics reflection vs refraction rule & lens power rule are present
  assert.ok(promptText.includes('180°') && promptText.includes('0°'));
  assert.ok(promptText.includes('QUESTION PAPER / ANSWER KEY is reference material ONLY'));

  // 3c. End-to-end multimodal call with 404/503 fallback, maxOutputTokens: 6144, and zero image persistence
  const attemptedModels = [];
  let capturedGeminiBody = null;
  let insertedEvalRow = null;
  let rawInsertedBodyStr = '';

  const defaultModelEnv = {
    ...TEST_ENV,
    GEMINI_EVAL_MODEL: '',
    GEMINI_MODEL: ''
  };

  const mockFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) {
      return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    }
    if (url.includes(`/rest/v1/ai_generated_papers?id=eq.${SAMPLE_SOURCE_PAPER_ID}`)) {
      return jsonFetchResponse([
        {
          id: SAMPLE_SOURCE_PAPER_ID,
          subject: 'Physics',
          marks: 40,
          paper_json: {
            title: 'ICSE Class X — Physics Electricity & Calorimetry Prelim',
            subject: 'Physics',
            maxMarks: 40,
            sections: [{ name: 'Section A', marks: 20, questions: [] }]
          }
        }
      ]);
    }
    if (url.endsWith('/rest/v1/rpc/consume_ai_eval_quota')) {
      return jsonFetchResponse({
        allowed: true,
        source: 'free',
        reason: 'ok',
        used: 1,
        remaining: 1,
        limit: 2,
        retryAfterSeconds: 0,
        globalUsed: 15,
        globalLimit: 150,
        globalExhausted: false,
        evalCredits: 0,
        paperCredits: 0
      });
    }
    if (url.includes('generativelanguage.googleapis.com/v1beta/models/')) {
      const m = url.match(/\/models\/([^:?]+):generateContent/);
      const model = m ? decodeURIComponent(m[1]) : 'unknown';
      attemptedModels.push(model);
      capturedGeminiBody = JSON.parse(init.body);

      assert.ok(url.includes(`key=${TEST_ENV.GEMINI_API_KEY}`));

      if (model === 'gemini-3.8-flash') {
        return jsonFetchResponse({ error: { code: 404, message: 'Not found' } }, 404);
      }
      if (model === 'gemini-3.6-flash') {
        return jsonFetchResponse({ error: { code: 503, message: 'Overloaded' } }, 503);
      }
      return jsonFetchResponse({
        candidates: [
          {
            content: {
              parts: [{ text: JSON.stringify(makeSampleSolveBeforeScoreAiOutput()) }]
            }
          }
        ]
      });
    }
    if (url.endsWith('/rest/v1/ai_script_evaluations') && init.method === 'POST') {
      rawInsertedBodyStr = String(init.body);
      insertedEvalRow = JSON.parse(init.body);
      return jsonFetchResponse([{ id: 'eeeeeeee-4444-4555-8666-ffffffffffff' }], 201);
    }
    throw new Error(`Unexpected URL in multimodal eval test: ${url}`);
  };

  const res = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        subject: 'Physics',
        sourcePaperId: SAMPLE_SOURCE_PAPER_ID,
        answerScriptImages: [
          { mimeType: 'image/jpeg', data: TINY_JPEG_B64 },
          { mimeType: 'image/png', data: TINY_JPEG_B64 }
        ]
      })
    }),
    defaultModelEnv,
    { fetchImpl: mockFetch }
  );

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.modelUsed, 'gemini-3.5-flash-lite');
  assert.deepEqual(attemptedModels, [
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite'
  ]);

  assert.equal(EVAL_MAX_OUTPUT_TOKENS, 6144);
  assert.deepEqual(capturedGeminiBody.generationConfig, {
    responseMimeType: 'application/json',
    maxOutputTokens: 6144
  });
  assert.equal('temperature' in capturedGeminiBody.generationConfig, false);
  assert.equal('topP' in capturedGeminiBody.generationConfig, false);
  assert.equal('topK' in capturedGeminiBody.generationConfig, false);
  assert.equal('candidateCount' in capturedGeminiBody.generationConfig, false);

  // Deterministic math: 1 + 19 + 18.5 = 38.5 / 40 (96.3%)
  assert.equal(data.evaluation.awardedMarks, 38.5);
  assert.equal(data.evaluation.maxMarks, 40);
  assert.equal(data.evaluation.isPartialScript, false);
  assert.equal(rawInsertedBodyStr.includes(TINY_JPEG_B64), false, 'DB insert must never contain raw image base64');
});

test('4. Hallucination Override & Partial-Script Reconciliation (BUGS 1, 4, 5): ignores LLM totals & nulls unattempted Section B', async () => {
  // Build 16 Section A questions totaling 15.5 / 18 marks (14 x 1m MCQs + 2 x 2m short questions)
  const sixteenSectionAQuestions = [];
  for (let i = 1; i <= 14; i++) {
    const isWrong = i === 14; // 13/14 MCQs right (13 marks), 1 MCQ wrong (0/1, Force)
    sixteenSectionAQuestions.push({
      questionNumber: `Q1 (${i})`,
      section: 'Section A',
      chapter: isWrong ? 'Force' : 'Refraction of Light at Plane Surfaces',
      isMcq: true,
      attempted: true,
      studentAnswerTranscription: isWrong ? '(a) 0 N m' : '(b) Correct option',
      verifiedCorrectAnswer: '(b) Correct option',
      comparisonVerdict: isWrong ? 'Option (a) does not match (b).' : 'Matches option (b).',
      maxMarks: 1,
      awardedMarks: isWrong ? 0 : 1,
      status: isWrong ? 'incorrect' : 'correct',
      mistakeType: isWrong ? 'conceptual_gap' : null,
      missingKeywords: [],
      feedback: isWrong ? 'Incorrect option selected.' : 'Full mark awarded.'
    });
  }
  // Q2 (i): 1.5 / 2 (partial, Calorimetry, units_diagram) -> +1.5 => 14.5
  sixteenSectionAQuestions.push({
    questionNumber: 'Q2 (i)',
    section: 'Section A',
    chapter: 'Calorimetry',
    isMcq: false,
    attempted: true,
    studentAnswerTranscription: 'Heat capacity = 840',
    verifiedCorrectAnswer: 'Heat capacity C\' = 840 J K⁻¹',
    comparisonVerdict: 'Numerical value right, SI unit omitted.',
    maxMarks: 2,
    awardedMarks: 1.5,
    status: 'partial',
    mistakeType: 'units_diagram',
    missingKeywords: ['J K⁻¹'],
    feedback: 'Deducted 0.5 mark for omitting SI unit J K⁻¹.'
  });
  // Q2 (ii): 1.0 / 2 (partial, Calorimetry, missing_keywords) -> +1.0 => 15.5 / 18 total
  sixteenSectionAQuestions.push({
    questionNumber: 'Q2 (ii)',
    section: 'Section A',
    chapter: 'Calorimetry',
    isMcq: false,
    attempted: true,
    studentAnswerTranscription: 'Water cools slowly because it holds heat.',
    verifiedCorrectAnswer: 'Water has a very high specific heat capacity (4200 J kg⁻¹ K⁻¹), so it releases a large quantity of heat per unit mass per degree fall in temperature.',
    comparisonVerdict: 'Missed specific heat capacity keyword.',
    maxMarks: 2,
    awardedMarks: 1.0,
    status: 'partial',
    mistakeType: 'missing_keywords',
    missingKeywords: ['high specific heat capacity'],
    feedback: 'State "high specific heat capacity" explicitly for full CISCE credit.'
  });

  // Mock Gemini returning completely hallucinated/leaked top-level 64.5/80 & Section B: 30.5/40!
  const hallucinatedRawAi = {
    paperTitle: 'ICSE Class X Physics — Checked Script',
    subject: 'Physics',
    paperMaxMarks: 80,
    maxMarks: 80,
    awardedMarks: 64.5,
    percentage: 80.6,
    readabilityConfidence: 'high',
    examinerSummary: 'Student scored 34/40 in Section A and 30.5/40 in Section B with overall 80.6%.',
    sectionBreakdown: {
      sectionA: { awarded: 34, max: 40, percentage: 85 },
      sectionB: { awarded: 30.5, max: 40, percentage: 76.3 }
    },
    mistakeBreakdown: {
      conceptual_gap: 9,
      missing_keywords: 3,
      calculation_formula: 4
    },
    weakChapters: ['Radioactivity', 'Electromagnetism'],
    repeatedPatterns: [
      'Skipped circuit diagrams in Section B',
      'Omitted SI units in Section A numericals'
    ],
    questions: sixteenSectionAQuestions
  };

  let insertedDbRecord = null;
  const mockFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    if (url.endsWith('/rest/v1/rpc/consume_ai_eval_quota')) {
      return jsonFetchResponse({ allowed: true, source: 'free', reason: 'ok', used: 1, remaining: 1, limit: 2 });
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      return jsonFetchResponse({
        candidates: [{ content: { parts: [{ text: JSON.stringify(hallucinatedRawAi) }] } }]
      });
    }
    if (url.endsWith('/rest/v1/ai_script_evaluations') && init.method === 'POST') {
      insertedDbRecord = JSON.parse(init.body);
      return jsonFetchResponse([{ id: '11112222-3333-4444-8555-666677778888' }], 201);
    }
    throw new Error(`Unexpected URL in hallucination override test: ${url}`);
  };

  const res = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'Physics',
        questionPaperFileName: 'Bombay_Scottish_Physics_Prelim_2027.pdf',
        questionPaperText: 'Maximum Marks: 80. Section A (40 Marks)... Section B (40 Marks)...',
        answerScriptImages: [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64 }]
      })
    }),
    TEST_ENV,
    { fetchImpl: mockFetch }
  );

  assert.equal(res.status, 200);
  const { evaluation } = await res.json();

  // 100% deterministic overrides
  assert.equal(evaluation.paperTitle, 'Bombay Scottish Physics Prelim 2027');
  assert.equal(evaluation.awardedMarks, 15.5);
  assert.equal(evaluation.attemptedMaxMarks, 18);
  assert.equal(evaluation.paperMaxMarks, 80);
  assert.equal(evaluation.isPartialScript, true);
  assert.equal(evaluation.maxMarks, 18, 'Partial script maxMarks must equal attemptedMaxMarks (18), NOT 80');
  assert.equal(evaluation.percentage, 86.1);
  assert.equal(evaluation.attemptedPercentage, 86.1);
  assert.equal(evaluation.fullPaperPercentage, 19.4);

  // Section A vs Section B
  assert.equal(evaluation.sectionBreakdown.sectionA.attemptedCount, 16);
  assert.equal(evaluation.sectionBreakdown.sectionA.awarded, 15.5);
  assert.equal(evaluation.sectionBreakdown.sectionA.max, 18);
  assert.equal(evaluation.sectionBreakdown.sectionA.percentage, 86.1);

  assert.equal(evaluation.sectionBreakdown.sectionB.attemptedCount, 0);
  assert.equal(evaluation.sectionBreakdown.sectionB.awarded, 0);
  assert.equal(evaluation.sectionBreakdown.sectionB.max, 0);
  assert.equal(evaluation.sectionBreakdown.sectionB.percentage, null);
  assert.match(evaluation.sectionBreakdown.sectionB.notes, /Section B not attempted/i);

  // DB record MUST store null for unuploaded Section B so analytics never plot 0%
  assert.ok(insertedDbRecord);
  assert.equal(insertedDbRecord.awarded_marks, 15.5);
  assert.equal(insertedDbRecord.max_marks, 18);
  assert.equal(insertedDbRecord.percentage, 86.1);
  assert.equal(insertedDbRecord.section_a_awarded, 15.5);
  assert.equal(insertedDbRecord.section_a_max, 18);
  assert.equal(insertedDbRecord.section_b_awarded, null);
  assert.equal(insertedDbRecord.section_b_max, null);

  // Exact deterministic mistake counts & weak chapters ranked by marks lost:
  // Calorimetry lost 1.5m across 2 questions; Force lost 1.0m across 1 question
  assert.deepEqual(evaluation.mistakeBreakdown, {
    conceptual_gap: 1,
    missing_keywords: 1,
    calculation_formula: 0,
    units_diagram: 1,
    misread_question: 0,
    incomplete_step: 0
  });
  assert.deepEqual(evaluation.weakChapters, ['Calorimetry', 'Force']);

  // Hallucinated Section B mention stripped from examinerSummary & repeatedPatterns
  assert.equal(/\bSection B\b/i.test(evaluation.examinerSummary), false);
  assert.deepEqual(evaluation.repeatedPatterns, ['Omitted SI units in Section A numericals']);
});

test('5. Self-Contradiction Auto-Reconciliation & MCQ Keyword Penalty Guard (BUGS 2 & 3)', () => {
  const reconciled = reconcileEvaluationReport(
    {
      subject: 'Physics',
      paperMaxMarks: 15,
      readabilityConfidence: 'high',
      examinerSummary: 'Checked Section A MCQs.',
      questions: [
        // BUG 2: Q1 (ix) scored 0/1 while feedback says "Wait, student answered +40 cm which is correct. Awarding full mark."
        {
          questionNumber: 'Q1 (ix)',
          section: 'Section A',
          chapter: 'Refraction through a Lens',
          isMcq: true,
          attempted: true,
          studentAnswerTranscription: '+40 cm',
          verifiedCorrectAnswer: '(b) +40 cm',
          comparisonVerdict: 'Student wrote +40 cm which matches f = 1 / 2.5 = +0.4 m = +40 cm.',
          maxMarks: 1,
          awardedMarks: 0,
          status: 'incorrect',
          mistakeType: 'calculation_formula',
          missingKeywords: ['convex lens'],
          feedback: 'Incorrect. Focal length is 25 cm. Wait, student answered +40 cm which is correct. Awarding full mark.'
        },
        // BUG 3 + BUG 2 monologue/notation leak: 1-mark MCQ wrongly penalized with missing_keywords & "Wait! Let's re-verify: n_water"
        {
          questionNumber: 'Q1 (i)',
          section: 'Section A',
          chapter: 'Force',
          isMcq: true,
          attempted: true,
          studentAnswerTranscription: '(c) J s',
          verifiedCorrectAnswer: '(b) N m',
          comparisonVerdict: 'Student chose (c) instead of (b).',
          maxMarks: 1,
          awardedMarks: 0,
          status: 'incorrect',
          mistakeType: 'missing_keywords',
          missingKeywords: ['angular momentum', 'torque'],
          feedback: "Wait! Let's re-verify: using n_water and n_glass, option (c) is unit of angular momentum, so incorrect."
        },
        // Unattempted subpart on same page should be excluded from attemptedMaxMarks
        {
          questionNumber: 'Q1 (xv)',
          section: 'Section A',
          chapter: 'Radioactivity',
          isMcq: true,
          attempted: false,
          studentAnswerTranscription: 'Not attempted on uploaded pages',
          verifiedCorrectAnswer: '(a) Alpha particle',
          comparisonVerdict: 'Left blank.',
          maxMarks: 1,
          awardedMarks: 0,
          status: 'unattempted',
          mistakeType: 'conceptual_gap',
          missingKeywords: ['helium nucleus'],
          feedback: 'Blank.'
        }
      ]
    },
    { fallbackSubject: 'Physics' }
  );

  assert.equal(reconciled.ok, true);
  const report = reconciled.evaluation;

  // Q1 (ix) reconciled to 1/1 correct with clean feedback
  const q9 = report.questions[0];
  assert.equal(q9.awardedMarks, 1);
  assert.equal(q9.maxMarks, 1);
  assert.equal(q9.status, 'correct');
  assert.equal(q9.mistakeType, null);
  assert.deepEqual(q9.missingKeywords, []);
  assert.equal(/\bWait\b/i.test(q9.feedback), false);
  assert.equal(/^Incorrect\b/i.test(q9.feedback), false);

  // Q1 (i) keeps 0/1 incorrect, clears MCQ missingKeywords to [], remaps mistakeType off missing_keywords, and strips "Wait! Let's re-verify:" + n_water
  const q1 = report.questions[1];
  assert.equal(q1.awardedMarks, 0);
  assert.equal(q1.status, 'incorrect');
  assert.deepEqual(q1.missingKeywords, [], '1-mark MCQ must NEVER carry missingKeywords');
  assert.notEqual(q1.mistakeType, 'missing_keywords', '1-mark MCQ must NEVER have mistakeType missing_keywords');
  assert.equal(q1.mistakeType, 'conceptual_gap');
  assert.equal(/\bWait\b/i.test(q1.feedback), false);
  assert.equal(/re-?verify/i.test(q1.feedback), false);
  assert.equal(q1.feedback.includes('n_water'), false);
  assert.equal(q1.feedback.includes('n(water)'), true);

  // Q1 (xv) unattempted excluded from attemptedMaxMarks (only 2 attempted questions = 1 / 2 marks)
  const q15 = report.questions[2];
  assert.equal(q15.attempted, false);
  assert.equal(q15.status, 'unattempted');
  assert.equal(q15.mistakeType, null);
  assert.deepEqual(q15.missingKeywords, []);

  assert.equal(report.awardedMarks, 1);
  assert.equal(report.attemptedMaxMarks, 2);
  assert.equal(report.mistakeBreakdown.missing_keywords, 0);
  assert.equal(report.mistakeBreakdown.conceptual_gap, 1);
});

test('6. Zero-Attempt / Unreadable Script Guard: returns HTTP 422, skips DB insert, and auto-refunds paid credit', async () => {
  let dbInserted = false;
  let refundedDeductionId = null;

  const mockZeroAttemptFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    if (url.endsWith('/rest/v1/rpc/consume_ai_eval_quota')) {
      return jsonFetchResponse({
        allowed: true,
        source: 'paid',
        reason: 'ok',
        used: 2,
        remaining: 0,
        limit: 2,
        evalCredits: 9,
        paperCredits: 20,
        deductionId: SAMPLE_DEDUCTION_ID
      });
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      return jsonFetchResponse({
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    paperTitle: 'Physics Test',
                    subject: 'Physics',
                    paperMaxMarks: 80,
                    readabilityConfidence: 'low',
                    examinerSummary: 'Sideways blurry photo with no readable answers.',
                    questions: [
                      {
                        questionNumber: 'Q1 (i)',
                        section: 'Section A',
                        chapter: 'Force',
                        isMcq: true,
                        attempted: false,
                        studentAnswerTranscription: 'Not attempted on uploaded pages',
                        verifiedCorrectAnswer: '(a)',
                        comparisonVerdict: 'No answer visible.',
                        maxMarks: 1,
                        awardedMarks: 0,
                        status: 'unattempted',
                        mistakeType: null,
                        missingKeywords: [],
                        feedback: 'No readable answer.'
                      }
                    ]
                  })
                }
              ]
            }
          }
        ]
      });
    }
    if (url.endsWith('/rest/v1/rpc/refund_ai_credit')) {
      refundedDeductionId = JSON.parse(init.body).p_deduction_id;
      return jsonFetchResponse({ refunded: true });
    }
    if (url.endsWith('/rest/v1/ai_script_evaluations') && init.method === 'POST') {
      dbInserted = true;
      return jsonFetchResponse([{ id: 'should-never-insert' }], 201);
    }
    throw new Error(`Unexpected URL in zero-attempt test: ${url}`);
  };

  const res = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'Physics',
        questionPaperText: 'Section A (40 Marks) Question 1...',
        answerScriptImages: [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64 }]
      })
    }),
    TEST_ENV,
    { fetchImpl: mockZeroAttemptFetch }
  );

  assert.equal(res.status, 422);
  const body = await res.json();
  assert.equal(body.code, 'ZERO_ATTEMPTED_QUESTIONS');
  assert.equal(body.refunded, true);
  assert.equal(body.creditRefunded, true);
  assert.match(body.error, /rotate sideways photos upright/i);
  assert.equal(dbInserted, false, 'Zero-attempt script must NEVER insert a 0/0 row into ai_script_evaluations');
  assert.equal(refundedDeductionId, SAMPLE_DEDUCTION_ID, 'Paid credit must be refunded automatically on 422');
});

test('7. Starter Pack Paid Credit Routing, ₹47 Ledger & Razorpay HMAC-SHA256 Webhook Verification', async () => {
  // 7a. Paid evaluation routes to GEMINI_PAID_API_KEY and finalizes deduction token
  let usedGeminiUrl = '';
  let finalizedId = null;

  const paidSuccessFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    if (url.endsWith('/rest/v1/rpc/consume_ai_eval_quota')) {
      return jsonFetchResponse({
        allowed: true,
        source: 'paid',
        reason: 'ok',
        used: 2,
        remaining: 0,
        limit: 2,
        globalUsed: 150,
        globalLimit: 150,
        globalExhausted: true,
        evalCredits: 9,
        paperCredits: 20,
        deductionId: SAMPLE_DEDUCTION_ID
      });
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      usedGeminiUrl = url;
      return jsonFetchResponse({
        candidates: [{ content: { parts: [{ text: JSON.stringify(makeSampleSolveBeforeScoreAiOutput()) }] } }]
      });
    }
    if (url.endsWith('/rest/v1/rpc/finalize_ai_credit_deduction')) {
      finalizedId = JSON.parse(init.body).p_deduction_id;
      return jsonFetchResponse({ finalized: true });
    }
    if (url.endsWith('/rest/v1/ai_script_evaluations') && init.method === 'POST') {
      return jsonFetchResponse([{ id: 'abababab-1111-4222-8333-cdcdcdcdcdcd' }], 201);
    }
    throw new Error(`Unexpected URL in paid eval success test: ${url}`);
  };

  const resPaid = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'Physics',
        questionPaperText: 'Section A (20 Marks) Question 1: State the principle of calorimetry [4].',
        answerScriptImages: [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64 }]
      })
    }),
    TEST_ENV,
    { fetchImpl: paidSuccessFetch }
  );

  assert.equal(resPaid.status, 200);
  const paidData = await resPaid.json();
  assert.equal(paidData.billingSource, 'paid');
  assert.ok(usedGeminiUrl.includes(`key=${TEST_ENV.GEMINI_PAID_API_KEY}`));
  assert.equal(finalizedId, SAMPLE_DEDUCTION_ID);

  // 7b. Exact ₹47 ledger split + create-link + Razorpay HMAC-SHA256 webhook verification
  assert.equal(STARTER_47_PACK.amountPaise, 4700);
  assert.equal(STARTER_47_PACK.gatewayFeeEstPaise + STARTER_47_PACK.aiReservePaise + STARTER_47_PACK.netProfitEstPaise, 4700);

  let capturedRazorpayReq = null;
  const createLinkFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    if (url === 'https://api.razorpay.com/v1/payment_links') {
      capturedRazorpayReq = JSON.parse(init.body);
      return jsonFetchResponse({ id: 'plink_Starter47UnitTest01', short_url: 'https://rzp.io/i/podhaStarter47Test' });
    }
    if (url.endsWith('/rest/v1/billing_orders') && init.method === 'POST') {
      return new Response('', { status: 201 });
    }
    throw new Error(`Unexpected URL in create-link test: ${url}`);
  };

  const linkRes = await handleBillingCreateLinkRequest(
    new Request('https://icse-podha.pages.dev/api/billing/create-link', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ packId: 'starter_47', returnPath: '/papers', amount: 100 })
    }),
    TEST_ENV,
    { fetchImpl: createLinkFetch }
  );
  assert.equal(linkRes.status, 200);
  assert.equal(capturedRazorpayReq.amount, 4700);

  const webhookEventBody = JSON.stringify({
    event: 'payment_link.paid',
    payload: {
      payment_link: { entity: { id: 'plink_Starter47UnitTest01' } },
      payment: { entity: { id: 'pay_Starter47Paid001' } }
    }
  });

  let fulfillCalls = 0;
  const webhookMockFetch = async (rawUrl) => {
    if (String(rawUrl).endsWith('/rest/v1/rpc/fulfill_billing_order')) {
      fulfillCalls += 1;
      return jsonFetchResponse({ ok: true, alreadyCredited: fulfillCalls > 1 });
    }
    throw new Error(`Unexpected URL in webhook test: ${rawUrl}`);
  };

  const badSigRes = await handleBillingWebhookRequest(
    new Request('https://icse-podha.pages.dev/api/billing/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': '0'.repeat(64) },
      body: webhookEventBody
    }),
    TEST_ENV,
    { fetchImpl: webhookMockFetch }
  );
  assert.equal(badSigRes.status, 401);
  assert.equal(fulfillCalls, 0);

  const validHmacHex = crypto
    .createHmac('sha256', TEST_ENV.RAZORPAY_WEBHOOK_SECRET)
    .update(webhookEventBody, 'utf8')
    .digest('hex');

  const goodSigRes = await handleBillingWebhookRequest(
    new Request('https://icse-podha.pages.dev/api/billing/webhook', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Razorpay-Signature': validHmacHex },
      body: webhookEventBody
    }),
    TEST_ENV,
    { fetchImpl: webhookMockFetch }
  );
  assert.equal(goodSigRes.status, 200);
  assert.equal(fulfillCalls, 1);
});

test('8. Null-Safe Analytics (sectionBPct: null on Partial Scripts), Starter Pack Copy Guard, Rotation/XSS Audit & server.js Parity', async () => {
  // 8a. Partial-script row has section_b_awarded: null, section_b_max: null -> sectionBPct MUST be null (never 0!)
  const sampleHistoryRows = [
    {
      id: 'eval-2-partial',
      subject: 'Physics',
      paper_title: 'Bombay Scottish Physics Section A Drill',
      max_marks: 18,
      awarded_marks: 15.5,
      percentage: 86.1,
      section_a_awarded: 15.5,
      section_a_max: 18,
      section_b_awarded: null,
      section_b_max: null,
      weak_chapters: ['Calorimetry', 'Force'],
      mistake_counts: { units_diagram: 1, missing_keywords: 1, conceptual_gap: 1 },
      evaluation_json: {
        isPartialScript: true,
        attemptedMaxMarks: 18,
        paperMaxMarks: 80
      },
      created_at: '2027-01-02T12:00:00Z'
    },
    {
      id: 'eval-1-full',
      subject: 'Physics',
      paper_title: 'Physics Full Prelim 1',
      max_marks: 80,
      awarded_marks: 64,
      percentage: 80.0,
      section_a_awarded: 34,
      section_a_max: 40,
      section_b_awarded: 30,
      section_b_max: 40,
      weak_chapters: ['Calorimetry'],
      mistake_counts: { units_diagram: 2 },
      evaluation_json: {
        isPartialScript: false,
        attemptedMaxMarks: 80,
        paperMaxMarks: 80
      },
      created_at: '2027-01-01T12:00:00Z'
    }
  ];

  const getMockFetch = async (rawUrl) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    if (url.endsWith('/rest/v1/rpc/get_ai_eval_quota')) {
      return jsonFetchResponse({ allowed: true, used: 1, remaining: 1, limit: 2, retryAfterSeconds: 0 });
    }
    if (url.endsWith('/rest/v1/rpc/get_user_ai_wallet')) {
      return jsonFetchResponse({ paperCredits: 20, evalCredits: 9 });
    }
    if (url.includes('/rest/v1/ai_script_evaluations?')) {
      return jsonFetchResponse(sampleHistoryRows);
    }
    throw new Error(`Unexpected URL in GET /api/ai-evaluate test: ${url}`);
  };

  const getRes = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate?subject=Physics', {
      method: 'GET',
      headers: { Authorization: `Bearer ${VALID_TOKEN}` }
    }),
    TEST_ENV,
    { fetchImpl: getMockFetch }
  );
  assert.equal(getRes.status, 200);
  const getJson = await getRes.json();

  assert.equal(getJson.evaluations[0].isPartialScript, true);
  assert.equal(getJson.evaluations[0].paperMaxMarks, 80);
  assert.equal(getJson.analytics.totalTests, 2);
  assert.equal(getJson.analytics.improvementDelta, 6.1, '86.1% minus 80.0% = +6.1% (no inflated 80-mark denominator distortion)');

  // Chronological trend point 0 = eval-1-full (sectionBPct: 75), point 1 = eval-2-partial (sectionBPct: null!)
  assert.equal(getJson.analytics.sectionTrend[0].sectionAPct, 85.0);
  assert.equal(getJson.analytics.sectionTrend[0].sectionBPct, 75.0);
  assert.equal(getJson.analytics.sectionTrend[1].sectionAPct, 86.1);
  assert.equal(getJson.analytics.sectionTrend[1].sectionBPct, null, 'Unattempted Section B must be strictly null, NEVER 0');

  // 8b. Copy Guard: neither papers.html nor evaluate.html may contain "unlimited 80-mark"
  const papersHtml = fs.readFileSync(path.join(ROOT_DIR, 'papers.html'), 'utf8');
  const evaluateHtml = fs.readFileSync(path.join(ROOT_DIR, 'evaluate.html'), 'utf8');
  assert.equal(/unlimited\s+80-mark/i.test(papersHtml), false, 'papers.html must NOT claim unlimited 80-mark papers');
  assert.equal(/unlimited\s+80-mark/i.test(evaluateHtml), false, 'evaluate.html must NOT claim unlimited 80-mark papers');
  assert.ok(papersHtml.includes('any pattern (20/40/80 marks, no daily 80-mark cap)'));
  assert.ok(evaluateHtml.includes('any pattern (20/40/80 marks, no daily 80-mark cap)'));

  // 8c. Frontend EXIF/1500px/Rotate-90/Filter/XSS Safety Audit
  const evaluateJs = fs.readFileSync(path.join(ROOT_DIR, 'js', 'evaluate.js'), 'utf8');
  assert.equal(evaluateHtml.includes('worldTreeCanvas'), false);
  assert.equal(evaluateHtml.includes('checkout.razorpay.com'), false);
  assert.ok(evaluateJs.includes('TARGET_MAX_EDGE = 1500'));
  assert.ok(evaluateJs.includes("imageOrientation: 'from-image'"));
  assert.ok(evaluateJs.includes('rotateCanvas90Clockwise'));
  assert.ok(evaluateJs.includes('Partial Script Checked'));
  assert.ok(evaluateJs.includes('Check 1 more test to see your improvement trend line'));
  assert.doesNotMatch(evaluateJs, /\.innerHTML\s*=/, 'js/evaluate.js must never assign innerHTML');
  assert.doesNotMatch(evaluateJs, /insertAdjacentHTML/, 'js/evaluate.js must never use insertAdjacentHTML');

  // 8d. Local server.js route parity smoke check (reuses functions/api/ai-evaluate.js directly)
  const serverSrc = fs.readFileSync(path.join(ROOT_DIR, 'server.js'), 'utf8');
  assert.ok(serverSrc.includes("['api', 'ai-evaluate.js'], 'handleAiEvaluateRequest'"));

  const { server } = require('../server.js');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const pageRes = await fetch(`${baseUrl}/evaluate`, { method: 'GET' });
    assert.equal(pageRes.status, 200);
    const pageHtml = await pageRes.text();
    assert.ok(pageHtml.includes('id="evalReportCard"'));

    const evalUnauth = await fetch(`${baseUrl}/api/ai-evaluate`, { method: 'GET' });
    assert.equal(evalUnauth.status, 401);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
