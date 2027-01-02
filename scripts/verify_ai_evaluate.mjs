#!/usr/bin/env node
/**
 * Offline Unit, Full-Paper Completeness, Deterministic Reconciliation & Security Verification Suite for:
 *  - CISCE AI Answer Script Evaluator & Test Analytics (/api/ai-evaluate + /evaluate)
 *  - ₹47 Board Starter Pack Credits & Razorpay Hosted Payment Link Billing (/api/billing/*)
 *
 * Strictly offline (ZERO live Gemini, Supabase, or Razorpay network calls).
 * Covers all prior hardening fixes AND full 80-mark paper completeness upgrades:
 *  1. Strict Bearer Auth Gate across /api/ai-evaluate and /api/billing/*
 *  2. Pre-quota caps: 10 QP, 8 Key, 16 Script accepted; 11 QP / 9 Key / 17 Script / >7.5 MB rejected 400 pre-quota
 *  3. maxOutputTokens === 16384 (zero temperature/topP/topK/candidateCount) + Hybrid text + diagram image prompt
 *  4. Hallucination override & partial-script reconciliation (15.5/18 attempted on 80m paper, Section B = null)
 *  5. Self-contradiction auto-fix, chain-of-thought stripping, & 1m MCQ keyword penalty guard
 *  6. MAX_TOKENS truncation fallback retry + auto-refund on BOTH free ('eval_free') and paid ('eval') errors & 422
 *  7. Subject 'auto' + mismatched dropdown -> 'Biology', Biology Q3 (ii) Section B preservation, & pageCoverage / coverageWarning
 *  8. Paid Starter Pack routing, ₹47 ledger split, & Razorpay HMAC-SHA256 webhook verification
 *  9. Null-safe analytics, SQL 'eval_free' migration check, hybrid/truncation/scan-receipt XSS audit, & server.js parity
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
  DEFAULT_EVAL_MODELS,
  MAX_QP_IMAGES,
  MAX_KEY_IMAGES,
  MAX_SCRIPT_IMAGES,
  MAX_COMBINED_BASE64_BYTES,
  resolveCanonicalIcseSubject,
  normalizeQuestionSection,
  resolveEvaluatorModelChain,
  sanitizeDiagnosticDetail,
  buildCisceEvaluatorMultimodalParts,
  reconcileEvaluationReport,
  computeEvaluationAnalytics,
  handleAiEvaluateRequest
} from '../functions/api/ai-evaluate.js';
import { DEFAULT_GEMINI_MODELS } from '../functions/api/ai-paper.js';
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
const FREE_DEDUCTION_ID = 'dddddddd-2222-4333-8444-eeeeeeeeeeee';

// Tiny valid base64 payload representing a compressed JPEG test page (>= 32 chars)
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
    detectedSubject: 'Physics',
    subject: 'Physics',
    paperMaxMarks: 40,
    readabilityConfidence: 'high',
    examinerSummary: 'Accurate MCQ selection and short reasoning in Section A; lost 1.5 marks in Section B due to omitted SI unit J kg⁻¹ K⁻¹.',
    repeatedPatterns: [
      'Omitting final SI unit after numerical calculation'
    ],
    pageCoverage: [
      {
        pageNumber: 1,
        readable: true,
        questionsFound: ['Q1 (i)', 'Q2 (i)'],
        note: 'Clear blue-ink handwriting.'
      },
      {
        pageNumber: 2,
        readable: true,
        questionsFound: ['Q5 (a)'],
        note: 'Clear calorimetry calculation.'
      }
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

test('2. Pre-Quota Page & Byte Caps: 10 QP + 8 Key + 16 Script accepted; 11 QP / 9 Key / 17 Script / >7.5 MB rejected 400 pre-quota', async () => {
  assert.equal(DAILY_EVAL_LIMIT, 2);
  assert.equal(GLOBAL_EVAL_LIMIT, 150);
  assert.equal(EVAL_COOLDOWN_SECONDS, 30);
  assert.equal(MAX_QP_IMAGES, 10);
  assert.equal(MAX_KEY_IMAGES, 8);
  assert.equal(MAX_SCRIPT_IMAGES, 16);
  assert.equal(MAX_COMBINED_BASE64_BYTES, Math.floor(7.5 * 1024 * 1024));

  let quotaConsumedCount = 0;
  let geminiCalledCount = 0;

  const strictPreQuotaMockFetch = async (rawUrl) => {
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

  const makePages = (n) => Array.from({ length: n }, (_, i) => ({
    mimeType: 'image/jpeg',
    data: TINY_JPEG_B64,
    pageNumber: i + 1
  }));

  // 2a. Empty answerScriptImages -> 400
  const resNoPages = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'auto',
        questionPaperText: 'Section A (40 Marks) Question 1...',
        answerScriptImages: []
      })
    }),
    TEST_ENV,
    { fetchImpl: strictPreQuotaMockFetch }
  );
  assert.equal(resNoPages.status, 400);

  // 2b. 11 Question Paper images -> 400 pre-quota
  const res11Qp = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'auto',
        questionPaperImages: makePages(11),
        answerScriptImages: makePages(1)
      })
    }),
    TEST_ENV,
    { fetchImpl: strictPreQuotaMockFetch }
  );
  assert.equal(res11Qp.status, 400);

  // 2c. 9 Answer Key images -> 400 pre-quota
  const res9Key = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'auto',
        questionPaperText: 'Section A (40 Marks) Question 1...',
        answerKeyImages: makePages(9),
        answerScriptImages: makePages(1)
      })
    }),
    TEST_ENV,
    { fetchImpl: strictPreQuotaMockFetch }
  );
  assert.equal(res9Key.status, 400);

  // 2d. 17 Answer Script images -> 400 pre-quota
  const res17Script = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'auto',
        questionPaperText: 'Section A (40 Marks) Question 1...',
        answerScriptImages: makePages(17)
      })
    }),
    TEST_ENV,
    { fetchImpl: strictPreQuotaMockFetch }
  );
  assert.equal(res17Script.status, 400);

  // 2e. Invalid MIME type & missing question paper -> 400 pre-quota
  const resBadMime = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'Physics',
        questionPaperText: 'Section A Question 1...',
        answerScriptImages: [{ mimeType: 'application/pdf', data: TINY_JPEG_B64 }]
      })
    }),
    TEST_ENV,
    { fetchImpl: strictPreQuotaMockFetch }
  );
  assert.equal(resBadMime.status, 400);

  const resMissingQp = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'Physics',
        answerScriptImages: makePages(1)
      })
    }),
    TEST_ENV,
    { fetchImpl: strictPreQuotaMockFetch }
  );
  assert.equal(resMissingQp.status, 400);

  // 2f. Oversized combined base64 payload (> 7.5 MB across 2 pages) -> 400 pre-quota
  const fourMbChunk = 'A'.repeat(4 * 1024 * 1024);
  assert.ok(fourMbChunk.length * 2 > MAX_COMBINED_BASE64_BYTES);
  const resOversized = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'Physics',
        questionPaperText: 'Section A Question 1...',
        answerScriptImages: [
          { mimeType: 'image/jpeg', data: fourMbChunk },
          { mimeType: 'image/jpeg', data: fourMbChunk }
        ]
      })
    }),
    TEST_ENV,
    { fetchImpl: strictPreQuotaMockFetch }
  );
  assert.equal(resOversized.status, 400);

  assert.equal(quotaConsumedCount, 0);
  assert.equal(geminiCalledCount, 0);

  // 2g. Exact maximum caps (10 QP + 8 Key + 16 Script = 34 images) ARE accepted cleanly!
  let maxCapGeminiPartsCount = 0;
  const maxCapMockFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    if (url.endsWith('/rest/v1/rpc/consume_ai_eval_quota')) {
      return jsonFetchResponse({
        allowed: true,
        source: 'free',
        reason: 'ok',
        used: 1,
        remaining: 1,
        limit: 2,
        deductionId: FREE_DEDUCTION_ID
      });
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      const bodyObj = JSON.parse(init.body);
      maxCapGeminiPartsCount = bodyObj.contents[0].parts.length;
      return jsonFetchResponse({
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(makeSampleSolveBeforeScoreAiOutput()) }] } }]
      });
    }
    if (url.endsWith('/rest/v1/ai_script_evaluations') && init.method === 'POST') {
      return jsonFetchResponse([{ id: '10101010-2020-4040-8080-909090909090' }], 201);
    }
    if (url.endsWith('/rest/v1/rpc/finalize_ai_credit_deduction')) {
      return jsonFetchResponse({ finalized: true });
    }
    throw new Error(`Unexpected URL in max-cap acceptance test: ${url}`);
  };

  const resMaxCaps = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'auto',
        questionPaperText: '[Page 1] Full 10-page Biology Prelim...',
        questionPaperImages: makePages(10),
        answerKeyText: '[Page 1] Official Marking Scheme...',
        answerKeyImages: makePages(8),
        answerScriptImages: makePages(16)
      })
    }),
    TEST_ENV,
    { fetchImpl: maxCapMockFetch }
  );
  assert.equal(resMaxCaps.status, 200);
  // 1 main prompt part + 2*(10 QP + 8 Key + 16 Script) = 69 parts
  assert.equal(maxCapGeminiPartsCount, 69);
});

test('3. Synced Model Chain, 4 Accuracy Rules, Hybrid Text+Images Prompt, Solve-Before-Score & maxOutputTokens === 16384', async () => {
  assert.deepEqual(DEFAULT_EVAL_MODELS, DEFAULT_GEMINI_MODELS);
  assert.deepEqual(resolveEvaluatorModelChain({}), [
    'gemini-3.5-flash-lite',
    'gemini-3.8-flash',
    'gemini-3.6-flash'
  ]);
  assert.deepEqual(resolveEvaluatorModelChain(TEST_ENV), [
    'gemini-custom-eval-override',
    'gemini-custom-general-override',
    'gemini-3.5-flash-lite',
    'gemini-3.8-flash',
    'gemini-3.6-flash'
  ]);

  // 3a. Hybrid prompt builder includes BOTH questionPaperText AND questionPaperImages (and answerKeyText + answerKeyImages)
  const hybridParts = buildCisceEvaluatorMultimodalParts({
    subject: 'auto',
    paperTitle: 'Chemistry Term Test (Misleading Label)',
    questionPaperFileName: 'Cathedral_Biology_Prelim_2027.pdf',
    questionPaperText: '[Page 1] Section A (40 Marks) Q1... [Page 3] Study the diagram of the human heart shown below.',
    questionPaperImages: [
      { mimeType: 'image/jpeg', data: TINY_JPEG_B64, pageNumber: 3 },
      { mimeType: 'image/jpeg', data: TINY_JPEG_B64, pageNumber: 5 }
    ],
    answerKeyText: '[Page 1] Official Marking Key: Q1 (i) (b)...',
    answerKeyImages: [
      { mimeType: 'image/jpeg', data: TINY_JPEG_B64, pageNumber: 2 }
    ],
    answerScriptImages: [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64, pageNumber: 1 }]
  });

  const promptText = hybridParts[0].text;
  assert.ok(promptText.includes('=== QUESTION PAPER REFERENCE TEXT (NOT STUDENT HANDWRITING) ==='));
  assert.ok(promptText.includes('Study the diagram of the human heart shown below.'));
  assert.ok(promptText.includes('=== ANSWER KEY / MARKING SCHEME REFERENCE TEXT (NOT STUDENT HANDWRITING) ==='));
  assert.ok(promptText.includes('Official Marking Key: Q1 (i) (b)'));

  const partTexts = hybridParts.filter(p => typeof p.text === 'string').map(p => p.text);
  const inlineImages = hybridParts.filter(p => p.inlineData);
  assert.equal(inlineImages.length, 4, 'Must attach 2 QP diagram images + 1 Key diagram image + 1 Script image alongside text');
  assert.ok(partTexts.some(t => t.includes('Question Paper Page / Diagram Image 1 of 2 (PDF Page 3)')));
  assert.ok(partTexts.some(t => t.includes('Question Paper Page / Diagram Image 2 of 2 (PDF Page 5)')));
  assert.ok(partTexts.some(t => t.includes('Official Answer Key / Diagram Image 1 of 1 (PDF Page 2)')));

  // Zero hardcoded example scores/titles + exhaustive coverage + pageCoverage + solve-before-score ordering
  assert.equal(promptText.includes('64.5'), false);
  assert.equal(promptText.includes('30.5'), false);
  assert.equal(promptText.includes('80.6'), false);
  assert.equal(promptText.includes('Checked Script'), false);
  assert.ok(promptText.includes('EXHAUSTIVE COVERAGE RULE'));
  assert.ok(promptText.includes('"detectedSubject"'));
  assert.ok(promptText.includes('"pageCoverage"'));

  // Verify ALL 4 production grading accuracy rules are present in the prompt
  assert.ok(promptText.includes('DIAGRAM LETTER / NUMBER MAPPING RULE'), 'Must include diagram letter/number mapping rule');
  assert.ok(promptText.includes('(label) \u2014 Part Name'), 'Must instruct stating both mapped label and part name');
  assert.ok(promptText.includes('EXACT QUESTION-NUMBER LOCK ON MCQs & SHORT ANSWERS'), 'Must include exact question-number lock rule');
  assert.ok(promptText.includes('NEVER blend two adjacent questions together'), 'Must forbid blending adjacent questions');
  assert.ok(promptText.includes('STRICT SECTION B & MULTI-MARK AUDIT (NO RUBBER-STAMPING)'), 'Must include strict Section B audit rule');
  assert.ok(promptText.includes('NEVER rubber-stamp Section B full marks'), 'Must forbid Section B rubber-stamping');
  assert.ok(promptText.includes('IGNORE MISLEADING PAPER TITLES FOR SUBJECT FEEDBACK'), 'Must include title-agnostic subject rule');
  assert.ok(promptText.includes('DISPLAY LABEL ONLY \u2014 NEVER USE AS SUBJECT EVIDENCE'), 'Must mark paperTitle header as display-only');

  const idxTranscribe = promptText.indexOf('"studentAnswerTranscription"');
  const idxVerified = promptText.indexOf('"verifiedCorrectAnswer"');
  const idxVerdict = promptText.indexOf('"comparisonVerdict"');
  const idxAwarded = promptText.indexOf('"awardedMarks"');
  assert.ok(idxTranscribe > 0 && idxVerified > idxTranscribe && idxVerdict > idxVerified && idxAwarded > idxVerdict);

  // 3b. End-to-end multimodal call with 404/503 fallback, maxOutputTokens === 16384, and zero image persistence
  const attemptedModels = [];
  let capturedGeminiBody = null;
  let rawInsertedBodyStr = '';
  let finalizedFreeId = null;

  const defaultModelEnv = {
    ...TEST_ENV,
    GEMINI_EVAL_MODEL: '',
    GEMINI_MODEL: ''
  };

  const mockFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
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
        deductionId: FREE_DEDUCTION_ID
      });
    }
    if (url.includes('generativelanguage.googleapis.com/v1beta/models/')) {
      const m = url.match(/\/models\/([^:?]+):generateContent/);
      const model = m ? decodeURIComponent(m[1]) : 'unknown';
      attemptedModels.push(model);
      capturedGeminiBody = JSON.parse(init.body);

      if (model === 'gemini-3.5-flash-lite') return jsonFetchResponse({ error: { code: 404 } }, 404);
      if (model === 'gemini-3.8-flash') return jsonFetchResponse({ error: { code: 503 } }, 503);
      return jsonFetchResponse({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [{ text: JSON.stringify(makeSampleSolveBeforeScoreAiOutput()) }]
            }
          }
        ]
      });
    }
    if (url.endsWith('/rest/v1/ai_script_evaluations') && init.method === 'POST') {
      rawInsertedBodyStr = String(init.body);
      return jsonFetchResponse([{ id: 'eeeeeeee-4444-4555-8666-ffffffffffff' }], 201);
    }
    if (url.endsWith('/rest/v1/rpc/finalize_ai_credit_deduction')) {
      finalizedFreeId = JSON.parse(init.body).p_deduction_id;
      return jsonFetchResponse({ finalized: true });
    }
    throw new Error(`Unexpected URL in multimodal eval test: ${url}`);
  };

  const res = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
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
  assert.equal(data.modelUsed, 'gemini-3.6-flash');
  assert.deepEqual(attemptedModels, ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.6-flash']);

  assert.equal(EVAL_MAX_OUTPUT_TOKENS, 16384);
  assert.deepEqual(capturedGeminiBody.generationConfig, {
    responseMimeType: 'application/json',
    maxOutputTokens: 16384
  });
  assert.equal('temperature' in capturedGeminiBody.generationConfig, false);
  assert.equal('topP' in capturedGeminiBody.generationConfig, false);
  assert.equal('topK' in capturedGeminiBody.generationConfig, false);
  assert.equal('candidateCount' in capturedGeminiBody.generationConfig, false);

  assert.equal(finalizedFreeId, FREE_DEDUCTION_ID, 'Completed free evaluation must finalize its eval_free deduction token');
  assert.equal(rawInsertedBodyStr.includes(TINY_JPEG_B64), false, 'DB insert must never contain raw image base64');
});

test('4. Hallucination Override & Partial-Script Reconciliation: ignores LLM totals & nulls unattempted Section B', async () => {
  const sixteenSectionAQuestions = [];
  for (let i = 1; i <= 14; i++) {
    const isWrong = i === 14;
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
  sixteenSectionAQuestions.push({
    questionNumber: 'Q2 (ii)',
    section: 'Section A',
    chapter: 'Calorimetry',
    isMcq: false,
    attempted: true,
    studentAnswerTranscription: 'Water cools slowly because it holds heat.',
    verifiedCorrectAnswer: 'Water has a very high specific heat capacity (4200 J kg⁻¹ K⁻¹).',
    comparisonVerdict: 'Missed specific heat capacity keyword.',
    maxMarks: 2,
    awardedMarks: 1.0,
    status: 'partial',
    mistakeType: 'missing_keywords',
    missingKeywords: ['high specific heat capacity'],
    feedback: 'State "high specific heat capacity" explicitly for full CISCE credit.'
  });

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
    mistakeBreakdown: { conceptual_gap: 9, missing_keywords: 3, calculation_formula: 4 },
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

  assert.equal(evaluation.paperTitle, 'Bombay Scottish Physics Prelim 2027');
  assert.equal(evaluation.awardedMarks, 15.5);
  assert.equal(evaluation.attemptedMaxMarks, 18);
  assert.equal(evaluation.paperMaxMarks, 80);
  assert.equal(evaluation.isPartialScript, true);
  assert.equal(evaluation.maxMarks, 18);
  assert.equal(evaluation.percentage, 86.1);
  assert.equal(evaluation.sectionBreakdown.sectionB.percentage, null);

  assert.ok(insertedDbRecord);
  assert.equal(insertedDbRecord.section_b_awarded, null);
  assert.equal(insertedDbRecord.section_b_max, null);
  assert.deepEqual(evaluation.weakChapters, ['Calorimetry', 'Force']);
  assert.equal(/\bSection B\b/i.test(evaluation.examinerSummary), false);
});

test('5. Self-Contradiction Auto-Reconciliation & MCQ Keyword Penalty Guard', () => {
  const reconciled = reconcileEvaluationReport(
    {
      subject: 'Physics',
      paperMaxMarks: 15,
      readabilityConfidence: 'high',
      examinerSummary: 'Checked Section A MCQs.',
      questions: [
        {
          questionNumber: 'Q1 (ix)',
          section: 'Section A',
          chapter: 'Refraction through a Lens',
          isMcq: true,
          attempted: true,
          studentAnswerTranscription: '+40 cm',
          verifiedCorrectAnswer: '(b) +40 cm',
          comparisonVerdict: 'Student wrote +40 cm which matches f = +40 cm.',
          maxMarks: 1,
          awardedMarks: 0,
          status: 'incorrect',
          mistakeType: 'calculation_formula',
          missingKeywords: ['convex lens'],
          feedback: 'Incorrect. Focal length is 25 cm. Wait, student answered +40 cm which is correct. Awarding full mark.'
        },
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

  assert.equal(report.questions[0].awardedMarks, 1);
  assert.equal(report.questions[0].status, 'correct');
  assert.equal(/\bWait\b/i.test(report.questions[0].feedback), false);

  assert.equal(report.questions[1].awardedMarks, 0);
  assert.deepEqual(report.questions[1].missingKeywords, []);
  assert.equal(report.questions[1].mistakeType, 'conceptual_gap');
  assert.equal(report.questions[1].feedback.includes('n(water)'), true);
  assert.equal(report.awardedMarks, 1);
  assert.equal(report.attemptedMaxMarks, 2);
});

test('6. 429 & MAX_TOKENS Fallback Retry, Diagnostic errorCode, Secret Redaction & Auto-Refund on Free ("eval_free") & Paid ("eval")', async () => {
  const cleanEnv = { ...TEST_ENV, GEMINI_EVAL_MODEL: '', GEMINI_MODEL: '' };

  // 6a. First model hits finishReason: 'MAX_TOKENS' -> automatically retries gemini-3.8-flash and succeeds!
  const retryModels = [];
  const truncRetryFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    if (url.endsWith('/rest/v1/rpc/consume_ai_eval_quota')) {
      return jsonFetchResponse({
        allowed: true,
        source: 'free',
        reason: 'ok',
        used: 1,
        remaining: 1,
        limit: 2,
        deductionId: FREE_DEDUCTION_ID
      });
    }
    if (url.includes('generativelanguage.googleapis.com/v1beta/models/')) {
      const m = url.match(/\/models\/([^:?]+):generateContent/);
      const model = m ? decodeURIComponent(m[1]) : 'unknown';
      retryModels.push(model);
      if (model === 'gemini-3.5-flash-lite') {
        return jsonFetchResponse({
          candidates: [
            {
              finishReason: 'MAX_TOKENS',
              content: { parts: [{ text: '{"paperTitle":"Truncated Biology Paper","questions":[{"questionNumber":"Q1"' }] }
            }
          ]
        });
      }
      return jsonFetchResponse({
        candidates: [
          {
            finishReason: 'STOP',
            content: { parts: [{ text: JSON.stringify(makeSampleSolveBeforeScoreAiOutput()) }] }
          }
        ]
      });
    }
    if (url.endsWith('/rest/v1/ai_script_evaluations') && init.method === 'POST') {
      return jsonFetchResponse([{ id: '22223333-4444-4555-8666-777788889999' }], 201);
    }
    if (url.endsWith('/rest/v1/rpc/finalize_ai_credit_deduction')) {
      return jsonFetchResponse({ finalized: true });
    }
    throw new Error(`Unexpected URL in MAX_TOKENS retry test: ${url}`);
  };

  const retryRes = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'Physics',
        questionPaperText: 'Section A (40 Marks)...',
        answerScriptImages: [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64 }]
      })
    }),
    cleanEnv,
    { fetchImpl: truncRetryFetch }
  );
  assert.equal(retryRes.status, 200);
  const retryJson = await retryRes.json();
  assert.equal(retryJson.modelUsed, 'gemini-3.8-flash');
  assert.deepEqual(retryModels, ['gemini-3.5-flash-lite', 'gemini-3.8-flash']);

  // 6b. All models hit finishReason: 'MAX_TOKENS' on source === 'free' -> refunds eval_free & returns errorCode: 'GEMINI_TRUNCATED'
  let refundedFreeMaxTokensId = null;
  let quotaRefreshedAfterRefund = false;
  const allTruncFreeFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    if (url.endsWith('/rest/v1/rpc/consume_ai_eval_quota')) {
      return jsonFetchResponse({
        allowed: true,
        source: 'free',
        reason: 'ok',
        used: 1,
        remaining: 1,
        limit: 2,
        retryAfterSeconds: 30,
        deductionId: FREE_DEDUCTION_ID
      });
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      return jsonFetchResponse({
        candidates: [{ finishReason: 'MAX_TOKENS', content: { parts: [{ text: '{"questions":[' }] } }]
      });
    }
    if (url.endsWith('/rest/v1/rpc/refund_ai_credit')) {
      refundedFreeMaxTokensId = JSON.parse(init.body).p_deduction_id;
      return jsonFetchResponse({ refunded: true, kind: 'eval_free' });
    }
    if (url.endsWith('/rest/v1/rpc/get_ai_eval_quota')) {
      quotaRefreshedAfterRefund = true;
      return jsonFetchResponse({
        allowed: true,
        used: 0,
        remaining: 2,
        limit: 2,
        retryAfterSeconds: 0,
        evalCredits: 0,
        paperCredits: 0
      });
    }
    throw new Error(`Unexpected URL in all-truncated free refund test: ${url}`);
  };

  const allTruncRes = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'auto',
        questionPaperText: 'Section A (40 Marks)...',
        answerScriptImages: [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64 }]
      })
    }),
    cleanEnv,
    { fetchImpl: allTruncFreeFetch }
  );
  assert.equal(allTruncRes.status, 502);
  const allTruncBody = await allTruncRes.json();
  assert.equal(allTruncBody.errorCode, 'GEMINI_TRUNCATED');
  assert.equal(allTruncBody.code, 'GEMINI_TRUNCATED');
  assert.equal(allTruncBody.refunded, true);
  assert.equal(allTruncBody.billingSource, 'free');
  assert.equal(refundedFreeMaxTokensId, FREE_DEDUCTION_ID);
  assert.equal(quotaRefreshedAfterRefund, true);
  assert.equal(allTruncBody.quota.remaining, 2);
  assert.equal(allTruncBody.quota.retryAfterSeconds, 0);

  // 6b-2. HTTP 429 on first model automatically advances to second model and succeeds with 200!
  const rateLimitModels = [];
  const first429ThenOkFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    if (url.endsWith('/rest/v1/rpc/consume_ai_eval_quota')) {
      return jsonFetchResponse({
        allowed: true,
        source: 'free',
        reason: 'ok',
        used: 1,
        remaining: 1,
        limit: 2,
        deductionId: FREE_DEDUCTION_ID
      });
    }
    if (url.includes('generativelanguage.googleapis.com/v1beta/models/')) {
      const m = url.match(/\/models\/([^:?]+):generateContent/);
      const model = m ? decodeURIComponent(m[1]) : 'unknown';
      rateLimitModels.push(model);
      if (model === 'gemini-3.5-flash-lite') {
        return jsonFetchResponse(
          { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for RPM/TPM' } },
          429
        );
      }
      return jsonFetchResponse({
        candidates: [
          {
            finishReason: 'STOP',
            content: { parts: [{ text: JSON.stringify(makeSampleSolveBeforeScoreAiOutput()) }] }
          }
        ]
      });
    }
    if (url.endsWith('/rest/v1/ai_script_evaluations') && init.method === 'POST') {
      return jsonFetchResponse([{ id: '42900000-1111-4222-8333-444455556666' }], 201);
    }
    if (url.endsWith('/rest/v1/rpc/finalize_ai_credit_deduction')) {
      return jsonFetchResponse({ finalized: true });
    }
    throw new Error(`Unexpected URL in 429-fallback-to-200 test: ${url}`);
  };

  const okAfter429Res = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'Physics',
        questionPaperText: 'Section A (40 Marks)...',
        answerScriptImages: [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64 }]
      })
    }),
    cleanEnv,
    { fetchImpl: first429ThenOkFetch }
  );
  assert.equal(okAfter429Res.status, 200);
  const okAfter429Json = await okAfter429Res.json();
  assert.equal(okAfter429Json.modelUsed, 'gemini-3.8-flash');
  assert.deepEqual(rateLimitModels, ['gemini-3.5-flash-lite', 'gemini-3.8-flash']);

  // 6b-3. All models return 429 -> refunds 'eval_free', returns errorCode: 'GEMINI_429', and strips ALL secrets/URLs from detail & logs
  const fakeGoogleKey = 'AIza' + 'SyTestLeakGuardValue9876543210abcdef';
  let refundedAll429Id = null;
  const all429Models = [];
  const capturedLogs = [];
  const origConsoleError = console.error;
  console.error = (...args) => {
    capturedLogs.push(args.join(' '));
  };

  let all429Res;
  try {
    const all429Fetch = async (rawUrl, init = {}) => {
      const url = String(rawUrl);
      if (url.endsWith('/auth/v1/user')) return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
      if (url.endsWith('/rest/v1/rpc/consume_ai_eval_quota')) {
        return jsonFetchResponse({
          allowed: true,
          source: 'free',
          reason: 'ok',
          used: 1,
          remaining: 1,
          limit: 2,
          retryAfterSeconds: 30,
          deductionId: FREE_DEDUCTION_ID
        });
      }
      if (url.includes('generativelanguage.googleapis.com/v1beta/models/')) {
        const m = url.match(/\/models\/([^:?]+):generateContent/);
        all429Models.push(m ? decodeURIComponent(m[1]) : 'unknown');
        return jsonFetchResponse(
          {
            error: {
              code: 429,
              status: 'RESOURCE_EXHAUSTED',
              message: `Rate limit at https://generativelanguage.googleapis.com/v1beta/models?key=${TEST_ENV.GEMINI_API_KEY} (${fakeGoogleKey})`
            }
          },
          429
        );
      }
      if (url.endsWith('/rest/v1/rpc/refund_ai_credit')) {
        refundedAll429Id = JSON.parse(init.body).p_deduction_id;
        return jsonFetchResponse({ refunded: true, kind: 'eval_free' });
      }
      if (url.endsWith('/rest/v1/rpc/get_ai_eval_quota')) {
        return jsonFetchResponse({
          allowed: true,
          used: 0,
          remaining: 2,
          limit: 2,
          retryAfterSeconds: 0,
          evalCredits: 0,
          paperCredits: 0
        });
      }
      throw new Error(`Unexpected URL in all-429 test: ${url}`);
    };

    all429Res = await handleAiEvaluateRequest(
      new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
        method: 'POST',
        headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subject: 'auto',
          questionPaperText: 'Section A (40 Marks)...',
          answerScriptImages: [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64 }]
        })
      }),
      cleanEnv,
      { fetchImpl: all429Fetch }
    );
  } finally {
    console.error = origConsoleError;
  }

  assert.equal(all429Res.status, 503);
  const all429Body = await all429Res.json();
  assert.deepEqual(all429Models, ['gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.6-flash']);
  assert.equal(all429Body.errorCode, 'GEMINI_429');
  assert.equal(all429Body.refunded, true);
  assert.equal(all429Body.billingSource, 'free');
  assert.equal(refundedAll429Id, FREE_DEDUCTION_ID);
  assert.equal(all429Body.quota.remaining, 2);
  assert.ok(typeof all429Body.detail === 'string' && all429Body.detail.length > 0);
  assert.equal(all429Body.detail.includes(TEST_ENV.GEMINI_API_KEY), false, 'detail must strip env GEMINI_API_KEY');
  assert.equal(all429Body.detail.includes(fakeGoogleKey), false, 'detail must strip AIza* keys');
  assert.equal(all429Body.detail.includes('generativelanguage.googleapis.com'), false, 'detail must strip upstream URLs');
  for (const logLine of capturedLogs) {
    assert.equal(logLine.includes(TEST_ENV.GEMINI_API_KEY), false, 'console.error must strip env GEMINI_API_KEY');
    assert.equal(logLine.includes(fakeGoogleKey), false, 'console.error must strip AIza* keys');
    assert.equal(logLine.includes('generativelanguage.googleapis.com'), false, 'console.error must strip upstream URLs');
  }
  assert.equal(
    sanitizeDiagnosticDetail(`Bearer ${VALID_TOKEN} https://example.com?key=${fakeGoogleKey}`, TEST_ENV).includes(VALID_TOKEN),
    false
  );

  // 6c. 422 ZERO_ATTEMPTED_QUESTIONS on source === 'free' AND source === 'paid' -> skips DB insert & auto-refunds BOTH
  for (const [sourceKind, dedId] of [['free', FREE_DEDUCTION_ID], ['paid', SAMPLE_DEDUCTION_ID]]) {
    let dbInserted = false;
    let refundedId = null;

    const mockZeroAttemptFetch = async (rawUrl, init = {}) => {
      const url = String(rawUrl);
      if (url.endsWith('/auth/v1/user')) return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
      if (url.endsWith('/rest/v1/rpc/consume_ai_eval_quota')) {
        return jsonFetchResponse({
          allowed: true,
          source: sourceKind,
          reason: 'ok',
          used: sourceKind === 'free' ? 1 : 2,
          remaining: sourceKind === 'free' ? 1 : 0,
          limit: 2,
          evalCredits: sourceKind === 'paid' ? 9 : 0,
          paperCredits: 20,
          deductionId: dedId
        });
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        return jsonFetchResponse({
          candidates: [
            {
              finishReason: 'STOP',
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      paperTitle: 'Biology Test',
                      detectedSubject: 'Biology',
                      subject: 'Biology',
                      paperMaxMarks: 80,
                      readabilityConfidence: 'low',
                      examinerSummary: 'Sideways blurry photo with no readable answers.',
                      questions: [
                        {
                          questionNumber: 'Q1 (i)',
                          section: 'Section A',
                          chapter: 'Genetics',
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
        refundedId = JSON.parse(init.body).p_deduction_id;
        return jsonFetchResponse({ refunded: true, kind: sourceKind === 'paid' ? 'eval' : 'eval_free' });
      }
      if (url.endsWith('/rest/v1/rpc/get_ai_eval_quota')) {
        return jsonFetchResponse({
          allowed: true,
          used: sourceKind === 'free' ? 0 : 2,
          remaining: sourceKind === 'free' ? 2 : 0,
          limit: 2,
          retryAfterSeconds: 0,
          evalCredits: sourceKind === 'paid' ? 10 : 0,
          paperCredits: 20
        });
      }
      if (url.endsWith('/rest/v1/ai_script_evaluations') && init.method === 'POST') {
        dbInserted = true;
        return jsonFetchResponse([{ id: 'should-never-insert' }], 201);
      }
      throw new Error(`Unexpected URL in zero-attempt ${sourceKind} test: ${url}`);
    };

    const res422 = await handleAiEvaluateRequest(
      new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
        method: 'POST',
        headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          subject: 'auto',
          questionPaperText: 'Section A (40 Marks) Question 1...',
          answerScriptImages: [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64 }]
        })
      }),
      TEST_ENV,
      { fetchImpl: mockZeroAttemptFetch }
    );

    assert.equal(res422.status, 422);
    const body422 = await res422.json();
    assert.equal(body422.code, 'ZERO_ATTEMPTED_QUESTIONS');
    assert.equal(body422.refunded, true);
    assert.equal(body422.billingSource, sourceKind);
    assert.equal(dbInserted, false);
    assert.equal(refundedId, dedId);
    if (sourceKind === 'free') {
      assert.equal(body422.quota.remaining, 2);
    } else {
      assert.equal(body422.quota.evalCredits, 10);
    }
  }
});

test('7. Subject Auto-Detect ("auto" & Mismatch -> "Biology"), Biology Q3 (ii) Section B Preservation, & pageCoverage / coverageWarning', async () => {
  assert.equal(resolveCanonicalIcseSubject('Science Paper 3 (Biology)'), 'Biology');
  assert.equal(resolveCanonicalIcseSubject('H.C.G. Paper 2 - Geography'), 'Geography');
  assert.equal(resolveCanonicalIcseSubject('auto'), null);

  // Biology Q1-Q2 -> Section A, Q3+ -> Section B when q.section is omitted; never overwrites valid Gemini section
  assert.equal(normalizeQuestionSection('Section B', 'Q3 (ii)', 'Biology'), 'Section B');
  assert.equal(normalizeQuestionSection('', 'Q3 (ii)', 'Biology'), 'Section B');
  assert.equal(normalizeQuestionSection('', 'Q2 (iv)', 'Biology'), 'Section A');
  assert.equal(normalizeQuestionSection('Section B', 'Q3 (i)', 'Physics'), 'Section B', 'Must never overwrite valid Section B returned by Gemini');
  assert.equal(normalizeQuestionSection('', 'Q3 (i)', 'Physics'), 'Section A');
  assert.equal(normalizeQuestionSection('', 'Q4 (i)', 'Physics'), 'Section B');

  // 7a. Subject 'auto' resolves cleanly to 'Biology' without mismatch flag
  const autoBio = reconcileEvaluationReport(
    {
      paperTitle: 'ICSE Biology Prelim 2027',
      detectedSubject: 'Science Paper 3 (Biology)',
      subject: 'Biology',
      paperMaxMarks: 80,
      readabilityConfidence: 'high',
      pageCoverage: [
        { pageNumber: 1, readable: true, questionsFound: ['Q1 (i)', 'Q2 I (a)'], note: 'Clear' },
        { pageNumber: 2, readable: true, questionsFound: ['Q3 (ii)'], note: 'Diagram drawn neatly' }
      ],
      questions: [
        {
          questionNumber: 'Q1 (i)',
          section: 'Section A',
          chapter: 'Genetics',
          isMcq: true,
          attempted: true,
          studentAnswerTranscription: '(c) X-linked recessive',
          verifiedCorrectAnswer: '(c) X-linked recessive',
          comparisonVerdict: 'Matches option (c).',
          maxMarks: 1,
          awardedMarks: 1,
          status: 'correct',
          mistakeType: null,
          missingKeywords: [],
          feedback: 'Correct.'
        },
        {
          questionNumber: 'Q3 (ii)',
          // Omit section intentionally to test Biology Q3+ Section B fallback inference!
          chapter: 'The Circulatory System',
          isMcq: false,
          attempted: true,
          studentAnswerTranscription: 'Bicuspid valve prevents backflow into left atrium.',
          verifiedCorrectAnswer: 'Bicuspid (mitral) valve prevents backflow of oxygenated blood from left ventricle into left atrium.',
          comparisonVerdict: 'Accurate function stated.',
          maxMarks: 2,
          awardedMarks: 2,
          status: 'correct',
          mistakeType: null,
          missingKeywords: [],
          feedback: 'Full marks awarded.'
        }
      ]
    },
    { submittedSubject: 'auto', hasSourcePaper: false, uploadedPagesCount: 2 }
  );

  assert.equal(autoBio.ok, true);
  assert.equal(autoBio.evaluation.subject, 'Biology');
  assert.equal(autoBio.evaluation.detectedSubject, 'Biology');
  assert.equal(autoBio.evaluation.selectedSubjectMismatch, false);
  assert.equal(autoBio.evaluation.questions[1].section, 'Section B');
  assert.equal(autoBio.evaluation.sectionBreakdown.sectionB.attemptedCount, 1);
  assert.equal(autoBio.evaluation.sectionBreakdown.sectionB.awarded, 2);
  assert.equal(autoBio.evaluation.coverageWarning, null);
  assert.equal(autoBio.evaluation.pageCoverage.length, 2);

  // 7b. Mismatched dropdown ('Physics' selected on custom upload when QP/script is 'Biology') + sparse 4-page upload & unreadable P3
  let persistedBioRow = null;
  const mismatchMockFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    if (url.endsWith('/rest/v1/rpc/consume_ai_eval_quota')) {
      return jsonFetchResponse({
        allowed: true,
        source: 'free',
        reason: 'ok',
        used: 1,
        remaining: 1,
        limit: 2,
        deductionId: FREE_DEDUCTION_ID
      });
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      return jsonFetchResponse({
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [
                {
                  text: JSON.stringify({
                    paperTitle: 'St. Marys Biology Prelim 2027',
                    detectedSubject: 'Biology',
                    subject: 'Biology',
                    paperMaxMarks: 80,
                    readabilityConfidence: 'medium',
                    pageCoverage: [
                      { pageNumber: 1, readable: true, questionsFound: ['Q1 (i)', 'Q1 (ii)'], note: 'Clear' },
                      { pageNumber: 2, readable: true, questionsFound: ['Q2 (a)'], note: 'Clear' },
                      { pageNumber: 3, readable: false, questionsFound: [], note: 'Sideways blurry photo' },
                      { pageNumber: 4, readable: true, questionsFound: ['Q3 (ii)'], note: 'Section B diagram' },
                      { pageNumber: 5, readable: true, questionsFound: ['Hallucinated P5'], note: 'Should be capped at 4' }
                    ],
                    questions: [
                      {
                        questionNumber: 'Q1 (i)',
                        section: 'Section A',
                        chapter: 'Photosynthesis',
                        isMcq: true,
                        attempted: true,
                        studentAnswerTranscription: '(a) Grana',
                        verifiedCorrectAnswer: '(a) Grana',
                        comparisonVerdict: 'Matches.',
                        maxMarks: 1,
                        awardedMarks: 1,
                        status: 'correct',
                        mistakeType: null,
                        missingKeywords: [],
                        feedback: 'Correct.'
                      },
                      {
                        questionNumber: 'Q1 (ii)',
                        section: 'Section A',
                        chapter: 'Transpiration',
                        isMcq: true,
                        attempted: true,
                        studentAnswerTranscription: '(b) Potometer',
                        verifiedCorrectAnswer: '(b) Potometer',
                        comparisonVerdict: 'Matches.',
                        maxMarks: 1,
                        awardedMarks: 1,
                        status: 'correct',
                        mistakeType: null,
                        missingKeywords: [],
                        feedback: 'Correct.'
                      },
                      {
                        questionNumber: 'Q2 (a)',
                        section: 'Section A',
                        chapter: 'Absorption by Roots',
                        isMcq: false,
                        attempted: true,
                        studentAnswerTranscription: 'Osmosis across semi-permeable membrane.',
                        verifiedCorrectAnswer: 'Movement of water molecules from higher water potential to lower water potential through a semi-permeable membrane.',
                        comparisonVerdict: 'Missed water potential gradient.',
                        maxMarks: 2,
                        awardedMarks: 1,
                        status: 'partial',
                        mistakeType: 'missing_keywords',
                        missingKeywords: ['higher to lower water potential'],
                        feedback: 'Specify direction of water gradient.'
                      },
                      {
                        questionNumber: 'Q3 (ii)',
                        section: 'Section B',
                        chapter: 'The Excretory System',
                        isMcq: false,
                        attempted: true,
                        studentAnswerTranscription: 'Ultrafiltration in Malpighian capsule.',
                        verifiedCorrectAnswer: 'Ultrafiltration in glomerulus / Bowman capsule due to hydrostatic pressure.',
                        comparisonVerdict: 'Correct.',
                        maxMarks: 2,
                        awardedMarks: 2,
                        status: 'correct',
                        mistakeType: null,
                        missingKeywords: [],
                        feedback: 'Full marks.'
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
    if (url.endsWith('/rest/v1/ai_script_evaluations') && init.method === 'POST') {
      persistedBioRow = JSON.parse(init.body);
      return jsonFetchResponse([{ id: '99998888-7777-4666-8555-444433332222' }], 201);
    }
    if (url.endsWith('/rest/v1/rpc/finalize_ai_credit_deduction')) {
      return jsonFetchResponse({ finalized: true });
    }
    throw new Error(`Unexpected URL in subject mismatch + pageCoverage test: ${url}`);
  };

  const fourScriptImgs = Array.from({ length: 4 }, (_, i) => ({
    mimeType: 'image/jpeg',
    data: TINY_JPEG_B64,
    pageNumber: i + 1
  }));

  const mismatchRes = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'Physics', // Stale dropdown selection on custom Biology upload
        questionPaperText: 'ICSE Class X Science Paper 3 (Biology) — Section A (40 Marks) Q1, Q2; Section B (40 Marks) Q3–Q8',
        answerScriptImages: fourScriptImgs
      })
    }),
    TEST_ENV,
    { fetchImpl: mismatchMockFetch }
  );

  assert.equal(mismatchRes.status, 200);
  const mismatchJson = await mismatchRes.json();
  const ev = mismatchJson.evaluation;

  assert.equal(ev.subject, 'Biology');
  assert.equal(ev.detectedSubject, 'Biology');
  assert.equal(ev.selectedSubjectMismatch, true);
  assert.equal(ev.originalSelectedSubject, 'Physics');
  assert.equal(ev.questions[3].questionNumber, 'Q3 (ii)');
  assert.equal(ev.questions[3].section, 'Section B');

  // pageCoverage capped to 4 uploaded pages, and coverageWarning flags BOTH sparse 4-page extraction (4 <= 5) AND P3 unreadable/empty!
  assert.equal(ev.uploadedPagesCount, 4);
  assert.equal(ev.pageCoverage.length, 4);
  assert.ok(ev.coverageWarning);
  assert.match(ev.coverageWarning, /Only 4 attempted questions extracted across 4 uploaded pages/i);
  assert.match(ev.coverageWarning, /P3/);

  // Persisted row saves corrected 'Biology' subject + pageCoverage/coverageWarning/selectedSubjectMismatch inside evaluation_json
  assert.ok(persistedBioRow);
  assert.equal(persistedBioRow.subject, 'Biology');
  assert.equal(persistedBioRow.section_b_awarded, 2);
  assert.equal(persistedBioRow.section_b_max, 2);
  assert.equal(persistedBioRow.evaluation_json.selectedSubjectMismatch, true);
  assert.equal(persistedBioRow.evaluation_json.uploadedPagesCount, 4);
  assert.equal(persistedBioRow.evaluation_json.pageCoverage.length, 4);
  assert.ok(persistedBioRow.evaluation_json.coverageWarning.includes('P3'));
});

test('8. Starter Pack Paid Credit Routing, ₹47 Ledger & Razorpay HMAC-SHA256 Webhook Verification', async () => {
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
        candidates: [{ finishReason: 'STOP', content: { parts: [{ text: JSON.stringify(makeSampleSolveBeforeScoreAiOutput()) }] } }]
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

test('9. Null-Safe Analytics, SQL "eval_free" Idempotent Migration, Hybrid/Truncation/Scan-Coverage XSS Audit & server.js Parity', async () => {
  // 9a. Partial-script row has section_b_awarded: null, section_b_max: null -> sectionBPct MUST be null (never 0!)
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
  assert.equal(getJson.analytics.improvementDelta, 6.1);
  assert.equal(getJson.analytics.sectionTrend[0].sectionBPct, 75.0);
  assert.equal(getJson.analytics.sectionTrend[1].sectionBPct, null);

  // 9b. SQL Migration Audit: idempotent DO $$ ... END $$ kind constraint upgrade & 'eval_free' refund logic
  const sqlMigration = fs.readFileSync(path.join(ROOT_DIR, 'supabase', 'ai_evaluator_and_credits.sql'), 'utf8');
  assert.ok(sqlMigration.includes("'eval_free'"), 'SQL migration must support eval_free deduction rows');
  assert.ok(/DO\s+\$\$[\s\S]+ai_credit_deductions_kind_check[\s\S]+END;?\s+\$\$/i.test(sqlMigration));
  assert.ok(/last_evaluated_at\s*=\s*NULL/i.test(sqlMigration), 'Free check refund must clear last_evaluated_at cooldown');

  // 9c. Copy Guard: neither papers.html nor evaluate.html may contain "unlimited 80-mark"
  const papersHtml = fs.readFileSync(path.join(ROOT_DIR, 'papers.html'), 'utf8');
  const evaluateHtml = fs.readFileSync(path.join(ROOT_DIR, 'evaluate.html'), 'utf8');
  assert.equal(/unlimited\s+80-mark/i.test(papersHtml), false);
  assert.equal(/unlimited\s+80-mark/i.test(evaluateHtml), false);
  assert.ok(papersHtml.includes('any pattern (20/40/80 marks, no daily 80-mark cap)'));
  assert.ok(evaluateHtml.includes('any pattern (20/40/80 marks, no daily 80-mark cap)'));
  assert.ok(evaluateHtml.includes('Auto-detect from Question Paper (Recommended)'));
  assert.ok(evaluateHtml.includes('id="evalQpTruncateWarn"'));
  assert.ok(evaluateHtml.includes('id="evalKeyTruncateWarn"'));
  assert.ok(evaluateHtml.includes('id="evalScriptTruncateWarn"'));

  // Ensure #evalErrorBox appears BEFORE #evalSubmitBtn in evaluate.html
  assert.ok(
    evaluateHtml.indexOf('id="evalErrorBox"') < evaluateHtml.indexOf('id="evalSubmitBtn"'),
    '#evalErrorBox must appear directly above #evalSubmitBtn'
  );

  // 9d. Frontend Caps, Adaptive Compression, Hybrid Diagram PDF, Scan Coverage & XSS Safety Audit
  const evaluateJs = fs.readFileSync(path.join(ROOT_DIR, 'js', 'evaluate.js'), 'utf8');
  assert.equal(evaluateHtml.includes('worldTreeCanvas'), false);
  assert.equal(evaluateHtml.includes('checkout.razorpay.com'), false);
  assert.ok(evaluateJs.includes('MAX_QP_PAGES = 10'));
  assert.ok(evaluateJs.includes('MAX_KEY_PAGES = 8'));
  assert.ok(evaluateJs.includes('MAX_SCRIPT_PAGES = 16'));
  assert.ok(evaluateJs.includes('REF_MAX_EDGE = 1150'));
  assert.ok(evaluateJs.includes('SCRIPT_MAX_EDGE = 1450'));
  assert.ok(evaluateJs.includes('MULTI_IMAGE_TPM_COUNT_THRESHOLD = 9'));
  assert.ok(evaluateJs.includes('MULTI_REF_MAX_EDGE = 960'));
  assert.ok(evaluateJs.includes('MULTI_REF_QUALITY = 0.64'));
  assert.ok(evaluateJs.includes('MULTI_SCRIPT_MAX_EDGE = 1200'));
  assert.ok(evaluateJs.includes('MULTI_SCRIPT_QUALITY = 0.72'));
  assert.ok(evaluateJs.includes('MULTI_SCRIPT_STEPDOWN_QUALITY = 0.60'));
  assert.ok(evaluateJs.includes('Ref: ${errCodeStr}'));
  assert.equal(evaluateJs.includes('rotOverlayBtn'), false, 'Duplicate top-right overlay rotate button must be removed');
  assert.ok(evaluateJs.includes('getOperatorList'));
  assert.ok(evaluateJs.includes('paintImageXObject'));
  assert.ok(evaluateJs.includes('were not included'));
  assert.ok(evaluateJs.includes('Your free daily check was automatically refunded.'));
  assert.ok(evaluateJs.includes('Your Starter Pack credit was automatically refunded.'));
  assert.ok(evaluateJs.includes('Scan Coverage'));
  assert.ok(evaluateJs.includes('Auto-corrected to'));
  assert.ok(evaluateJs.includes('`Read: ${cleanOneLineRead}`'));
  assert.ok(evaluateJs.includes("imageOrientation: 'from-image'"));
  assert.ok(evaluateJs.includes('rotateCanvas90Clockwise'));
  assert.doesNotMatch(evaluateJs, /\.innerHTML\s*=/, 'js/evaluate.js must never assign innerHTML');
  assert.doesNotMatch(evaluateJs, /insertAdjacentHTML/, 'js/evaluate.js must never use insertAdjacentHTML');

  // 9e. Local server.js route parity smoke check (reuses functions/api/ai-evaluate.js directly)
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
