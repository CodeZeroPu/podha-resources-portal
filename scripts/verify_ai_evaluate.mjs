#!/usr/bin/env node
/**
 * Offline Unit & Security Verification Suite for:
 *  - CISCE AI Answer Script Evaluator & Test Analytics (/api/ai-evaluate + /evaluate)
 *  - ₹47 Board Starter Pack Credits & Razorpay Hosted Payment Link Billing (/api/billing/*)
 *
 * Strictly offline (ZERO live Gemini, Supabase, or Razorpay network calls).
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
  GEMINI_MODEL: 'gemini-custom-vision-test',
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

function makeSampleEvaluationOutput(overrides = {}) {
  return {
    paperTitle: 'ICSE Class X — Physics Electricity & Calorimetry Prelim',
    subject: 'Physics',
    maxMarks: 40,
    awardedMarks: 31.5,
    percentage: 78.8,
    readabilityConfidence: 'high',
    examinerSummary: 'Strong numerical substitution in Section A, but lost 2.5 marks in Section B due to omitted SI units and missing calorimetry assumptions.',
    sectionBreakdown: {
      sectionA: {
        awarded: 17.5,
        max: 20,
        percentage: 87.5,
        notes: 'Accurate MCQs and short definitions.'
      },
      sectionB: {
        awarded: 14,
        max: 20,
        percentage: 70.0,
        notes: 'Missed final SI unit J kg⁻¹ K⁻¹ in Q3(ii) and incomplete ray diagram arrows.'
      }
    },
    mistakeBreakdown: {
      conceptual_gap: 0,
      missing_keywords: 2,
      calculation_formula: 1,
      units_diagram: 2,
      misread_question: 0,
      incomplete_step: 1
    },
    weakChapters: ['Calorimetry', 'Current Electricity'],
    repeatedPatterns: [
      'Omitting final SI unit after numerical calculation',
      'Missing "no heat loss to surroundings" assumption in calorimetry'
    ],
    questions: [
      {
        questionNumber: 'Q1(i)',
        section: 'Section A',
        chapter: 'Current Electricity',
        maxMarks: 1,
        awardedMarks: 1,
        status: 'correct',
        mistakeType: 'none',
        studentAnswerSummary: 'Selected (b) Ohm-metre.',
        feedback: 'Full mark awarded.',
        missingKeywords: [],
        modelAnswerSnippet: '(b) Ω m'
      },
      {
        questionNumber: 'Q3(ii)',
        section: 'Section B',
        chapter: 'Calorimetry',
        maxMarks: 4,
        awardedMarks: 2.5,
        status: 'partial',
        mistakeType: 'units_diagram',
        studentAnswerSummary: 'Applied m₁c₁ΔT = m₂c₂ΔT and obtained 420.',
        feedback: 'Correct heat balance equation [1.5] and substitution [1], but omitted SI unit J kg⁻¹ K⁻¹ [-1] and heat-loss assumption [-0.5].',
        missingKeywords: ['J kg⁻¹ K⁻¹', 'no heat lost to surroundings'],
        modelAnswerSnippet: 'By principle of calorimetry (assuming no heat loss): c = 420 J kg⁻¹ K⁻¹.'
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

  // GET /api/ai-evaluate without token
  const evalGetNoAuth = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', { method: 'GET' }),
    TEST_ENV,
    { fetchImpl: mockAuthFetch }
  );
  assert.equal(evalGetNoAuth.status, 401);

  // POST /api/ai-evaluate with forged token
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

  // DELETE /api/ai-evaluate without token
  const evalDelNoAuth = await handleAiEvaluateRequest(
    new Request(`https://icse-podha.pages.dev/api/ai-evaluate?id=${SAMPLE_SOURCE_PAPER_ID}`, { method: 'DELETE' }),
    TEST_ENV,
    { fetchImpl: mockAuthFetch }
  );
  assert.equal(evalDelNoAuth.status, 401);

  // GET /api/billing/status without token
  const billStatusNoAuth = await handleBillingStatusRequest(
    new Request('https://icse-podha.pages.dev/api/billing/status', { method: 'GET' }),
    TEST_ENV,
    { fetchImpl: mockAuthFetch }
  );
  assert.equal(billStatusNoAuth.status, 401);

  // POST /api/billing/create-link without token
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

  // 2c. Invalid MIME type (application/pdf or image/gif inside answerScriptImages)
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

  // 2d. Missing question paper source (no sourcePaperId, no questionPaperText, no questionPaperImages)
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

  assert.equal(quotaConsumedCount, 0, 'Zero quota RPC calls should occur on invalid inputs');
  assert.equal(geminiCalledCount, 0, 'Zero Gemini calls should occur on invalid inputs');
});

test('3. Multimodal Evaluation, 404/503 Fallback, Strict generationConfig (maxOutputTokens: 5120) & Zero Image DB Persistence', async () => {
  const attemptedModels = [];
  let capturedGeminiBody = null;
  let insertedEvalRow = null;
  let rawInsertedBodyStr = '';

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

      assert.ok(
        url.includes(`key=${TEST_ENV.GEMINI_API_KEY}`),
        'Free evaluation must use GEMINI_API_KEY'
      );

      if (model === 'gemini-custom-vision-test') {
        return jsonFetchResponse({ error: { code: 404, message: 'Not found' } }, 404);
      }
      if (model === 'gemini-3.5-flash-lite') {
        return jsonFetchResponse({ error: { code: 503, message: 'Overloaded' } }, 503);
      }
      return jsonFetchResponse({
        candidates: [
          {
            content: {
              parts: [{ text: JSON.stringify(makeSampleEvaluationOutput()) }]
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
    TEST_ENV,
    { fetchImpl: mockFetch }
  );

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.ok, true);
  assert.equal(data.billingSource, 'free');
  assert.equal(data.modelUsed, 'gemini-3.8-flash');
  assert.equal(data.evaluationId, 'eeeeeeee-4444-4555-8666-ffffffffffff');
  assert.equal(data.evaluation.awardedMarks, 31.5);
  assert.equal(data.evaluation.maxMarks, 40);

  // Verify model fallback order
  assert.deepEqual(attemptedModels, [
    'gemini-custom-vision-test',
    'gemini-3.5-flash-lite',
    'gemini-3.8-flash'
  ]);

  // Verify strict generationConfig (responseMimeType + maxOutputTokens: 5120 ONLY)
  assert.ok(capturedGeminiBody);
  assert.deepEqual(capturedGeminiBody.generationConfig, {
    responseMimeType: 'application/json',
    maxOutputTokens: EVAL_MAX_OUTPUT_TOKENS
  });
  assert.equal(EVAL_MAX_OUTPUT_TOKENS, 5120);
  assert.equal('temperature' in capturedGeminiBody.generationConfig, false);
  assert.equal('topP' in capturedGeminiBody.generationConfig, false);
  assert.equal('topK' in capturedGeminiBody.generationConfig, false);
  assert.equal('candidateCount' in capturedGeminiBody.generationConfig, false);

  // Verify inlineData image parts were passed to Gemini
  const parts = capturedGeminiBody.contents[0].parts;
  const inlineImageParts = parts.filter(p => p && p.inlineData);
  assert.equal(inlineImageParts.length, 2);
  assert.equal(inlineImageParts[0].inlineData.mimeType, 'image/jpeg');
  assert.equal(inlineImageParts[1].inlineData.mimeType, 'image/png');

  // Verify ZERO raw images or base64 data were stored in Supabase ai_script_evaluations
  assert.ok(insertedEvalRow);
  assert.equal(insertedEvalRow.user_id, VERIFIED_USER_ID);
  assert.equal(insertedEvalRow.source_paper_id, SAMPLE_SOURCE_PAPER_ID);
  assert.equal(insertedEvalRow.section_a_awarded, 17.5);
  assert.equal(insertedEvalRow.section_b_awarded, 14);
  assert.equal(rawInsertedBodyStr.includes(TINY_JPEG_B64), false, 'DB insert must never contain raw image base64');
  assert.equal('answerScriptImages' in insertedEvalRow, false);
  assert.equal('inlineData' in insertedEvalRow.evaluation_json, false);
});

test('4. Starter Pack Paid Credit Routing & Tamper-Proof Auto-Refund on Gemini Failure', async () => {
  let usedGeminiUrl = '';
  let finalizedId = null;

  // 4a. Paid evaluation routes to GEMINI_PAID_API_KEY and finalizes deduction token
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
        retryAfterSeconds: 0,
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
        candidates: [{ content: { parts: [{ text: JSON.stringify(makeSampleEvaluationOutput()) }] } }]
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
        questionPaperText: 'Section A (20 Marks) Question 1: State the principle of calorimetry and define specific heat capacity [4].',
        answerScriptImages: [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64 }]
      })
    }),
    TEST_ENV,
    { fetchImpl: paidSuccessFetch }
  );

  assert.equal(resPaid.status, 200);
  const paidData = await resPaid.json();
  assert.equal(paidData.billingSource, 'paid');
  assert.equal(paidData.quota.evalCredits, 9);
  assert.ok(usedGeminiUrl.includes(`key=${TEST_ENV.GEMINI_PAID_API_KEY}`), 'Paid eval must route to GEMINI_PAID_API_KEY');
  assert.equal(finalizedId, SAMPLE_DEDUCTION_ID);

  // 4b. When GEMINI_PAID_API_KEY is unset, paid eval falls back to GEMINI_API_KEY; if Gemini fails, calls refund_ai_credit
  let fallbackKeyUrl = '';
  let refundedDeductionId = null;
  const envWithoutSeparatePaidKey = { ...TEST_ENV, GEMINI_PAID_API_KEY: '' };

  const paidFailFetch = async (rawUrl, init = {}) => {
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
        evalCredits: 8,
        paperCredits: 20,
        deductionId: SAMPLE_DEDUCTION_ID
      });
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      fallbackKeyUrl = url;
      return jsonFetchResponse({ error: { code: 500, message: 'Upstream vision failure' } }, 500);
    }
    if (url.endsWith('/rest/v1/rpc/refund_ai_credit')) {
      refundedDeductionId = JSON.parse(init.body).p_deduction_id;
      return jsonFetchResponse({ refunded: true });
    }
    throw new Error(`Unexpected URL in paid eval refund test: ${url}`);
  };

  const resRefund = await handleAiEvaluateRequest(
    new Request('https://icse-podha.pages.dev/api/ai-evaluate', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        subject: 'Physics',
        questionPaperText: 'Section A (20 Marks) Question 1: State the principle of calorimetry and define specific heat capacity [4].',
        answerScriptImages: [{ mimeType: 'image/jpeg', data: TINY_JPEG_B64 }]
      })
    }),
    envWithoutSeparatePaidKey,
    { fetchImpl: paidFailFetch }
  );

  assert.equal(resRefund.status, 502);
  const refundData = await resRefund.json();
  assert.ok(fallbackKeyUrl.includes(`key=${TEST_ENV.GEMINI_API_KEY}`), 'Should fall back cleanly to GEMINI_API_KEY');
  assert.equal(refundData.creditRefunded, true);
  assert.equal(refundedDeductionId, SAMPLE_DEDUCTION_ID);
  assert.equal(refundData.quota.evalCredits, 9, 'Wallet count in response should reflect refunded credit');
});

test('5. ₹47 Starter Pack Billing Link Ledger & Razorpay HMAC-SHA256 Webhook Verification', async () => {
  // Verify exact ₹47 ledger split constants (20% AI reserve = 940 paise)
  assert.equal(STARTER_47_PACK.amountPaise, 4700);
  assert.equal(STARTER_47_PACK.gatewayFeeEstPaise, 111);
  assert.equal(STARTER_47_PACK.aiReservePaise, 940);
  assert.equal(STARTER_47_PACK.netProfitEstPaise, 3649);
  assert.equal(
    STARTER_47_PACK.gatewayFeeEstPaise + STARTER_47_PACK.aiReservePaise + STARTER_47_PACK.netProfitEstPaise,
    STARTER_47_PACK.amountPaise
  );
  assert.equal(STARTER_47_PACK.paperCredits, 20);
  assert.equal(STARTER_47_PACK.evalCredits, 10);

  // 5a. POST /api/billing/create-link creates server-locked ₹47 payment link & logs billing_orders
  let capturedRazorpayReq = null;
  let capturedBillingOrder = null;

  const createLinkFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    if (url === 'https://api.razorpay.com/v1/payment_links') {
      capturedRazorpayReq = JSON.parse(init.body);
      return jsonFetchResponse({
        id: 'plink_Starter47UnitTest01',
        short_url: 'https://rzp.io/i/podhaStarter47Test'
      });
    }
    if (url.endsWith('/rest/v1/billing_orders') && init.method === 'POST') {
      capturedBillingOrder = JSON.parse(init.body);
      return new Response('', { status: 201 });
    }
    throw new Error(`Unexpected URL in create-link test: ${url}`);
  };

  const linkRes = await handleBillingCreateLinkRequest(
    new Request('https://icse-podha.pages.dev/api/billing/create-link', {
      method: 'POST',
      headers: { Authorization: `Bearer ${VALID_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ packId: 'starter_47', returnPath: '/papers', amount: 100 }) // forged amount ignored!
    }),
    TEST_ENV,
    { fetchImpl: createLinkFetch }
  );

  assert.equal(linkRes.status, 200);
  const linkBody = await linkRes.json();
  assert.equal(linkBody.checkoutUrl, 'https://rzp.io/i/podhaStarter47Test');
  assert.equal(capturedRazorpayReq.amount, 4700, 'Amount must be locked server-side to 4700 paise');
  assert.equal(capturedRazorpayReq.currency, 'INR');
  assert.equal(capturedRazorpayReq.callback_url, 'https://icse-podha.pages.dev/papers?payment=success');
  assert.equal(capturedBillingOrder.user_id, VERIFIED_USER_ID);
  assert.equal(capturedBillingOrder.amount_paise, 4700);
  assert.equal(capturedBillingOrder.ai_reserve_paise, 940);
  assert.equal(capturedBillingOrder.paper_credits_granted, 20);
  assert.equal(capturedBillingOrder.eval_credits_granted, 10);
  assert.equal(capturedBillingOrder.razorpay_payment_link_id, 'plink_Starter47UnitTest01');

  // 5b. Webhook rejects invalid/forged HMAC signature with 401
  const webhookEventBody = JSON.stringify({
    event: 'payment_link.paid',
    payload: {
      payment_link: { entity: { id: 'plink_Starter47UnitTest01' } },
      payment: { entity: { id: 'pay_Starter47Paid001' } }
    }
  });

  let fulfillCalls = 0;
  let capturedFulfillArgs = null;
  let capturedFulfillAuthHeader = '';

  const webhookMockFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/rest/v1/rpc/fulfill_billing_order')) {
      fulfillCalls += 1;
      capturedFulfillAuthHeader = init.headers.Authorization || init.headers.authorization || '';
      capturedFulfillArgs = JSON.parse(init.body);
      return jsonFetchResponse({
        ok: true,
        alreadyCredited: fulfillCalls > 1,
        userId: VERIFIED_USER_ID,
        paperCreditsAdded: fulfillCalls === 1 ? 20 : 0,
        evalCreditsAdded: fulfillCalls === 1 ? 10 : 0
      });
    }
    throw new Error(`Unexpected URL in webhook test: ${url}`);
  };

  const badSigRes = await handleBillingWebhookRequest(
    new Request('https://icse-podha.pages.dev/api/billing/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': '0000000000000000000000000000000000000000000000000000000000000000'
      },
      body: webhookEventBody
    }),
    TEST_ENV,
    { fetchImpl: webhookMockFetch }
  );
  assert.equal(badSigRes.status, 401);
  assert.equal(fulfillCalls, 0, 'fulfill_billing_order must never execute on bad signature');

  // 5c. Webhook accepts authentic HMAC-SHA256 signature and invokes service_role RPC idempotently
  const validHmacHex = crypto
    .createHmac('sha256', TEST_ENV.RAZORPAY_WEBHOOK_SECRET)
    .update(webhookEventBody, 'utf8')
    .digest('hex');

  const goodSigRes = await handleBillingWebhookRequest(
    new Request('https://icse-podha.pages.dev/api/billing/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': validHmacHex
      },
      body: webhookEventBody
    }),
    TEST_ENV,
    { fetchImpl: webhookMockFetch }
  );
  assert.equal(goodSigRes.status, 200);
  assert.equal(fulfillCalls, 1);
  assert.equal(capturedFulfillAuthHeader, `Bearer ${TEST_ENV.SUPABASE_SERVICE_ROLE_KEY}`);
  assert.deepEqual(capturedFulfillArgs, {
    p_payment_link_id: 'plink_Starter47UnitTest01',
    p_razorpay_payment_id: 'pay_Starter47Paid001'
  });

  // Duplicate webhook replay remains 200 idempotent
  const replayRes = await handleBillingWebhookRequest(
    new Request('https://icse-podha.pages.dev/api/billing/webhook', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Razorpay-Signature': validHmacHex
      },
      body: webhookEventBody
    }),
    TEST_ENV,
    { fetchImpl: webhookMockFetch }
  );
  assert.equal(replayRes.status, 200);
  const replayJson = await replayRes.json();
  assert.equal(replayJson.fulfillment.alreadyCredited, true);
});

test('6. Cross-Test Analytics, SQL Security, Lightweight Mobile /evaluate & Local server.js Parity', async () => {
  // 6a. Cross-test analytics math (Section A vs B trend, delta, repeated mistakes, recurring weak chapters)
  const sampleHistoryRows = [
    // Newest first (as returned by PostgREST order=created_at.desc)
    {
      id: 'eval-3',
      subject: 'Physics',
      paper_title: 'Physics Prelim 3',
      max_marks: 80,
      awarded_marks: 68,
      percentage: 85.0,
      section_a_awarded: 36,
      section_a_max: 40,
      section_b_awarded: 32,
      section_b_max: 40,
      weak_chapters: ['Calorimetry', 'Household Circuits'],
      mistake_counts: { units_diagram: 1, missing_keywords: 1 },
      created_at: '2027-01-03T10:00:00Z'
    },
    {
      id: 'eval-2',
      subject: 'Physics',
      paper_title: 'Physics Prelim 2',
      max_marks: 40,
      awarded_marks: 30,
      percentage: 75.0,
      section_a_awarded: 16,
      section_a_max: 20,
      section_b_awarded: 14,
      section_b_max: 20,
      weak_chapters: ['Calorimetry', 'Sound'],
      mistake_counts: { units_diagram: 3, calculation_formula: 1 },
      created_at: '2027-01-02T10:00:00Z'
    },
    {
      id: 'eval-1',
      subject: 'Physics',
      paper_title: 'Physics Prelim 1',
      max_marks: 40,
      awarded_marks: 26,
      percentage: 65.0,
      section_a_awarded: 14,
      section_a_max: 20,
      section_b_awarded: 12,
      section_b_max: 20,
      weak_chapters: ['Calorimetry'],
      mistake_counts: { units_diagram: 2, missing_keywords: 2 },
      created_at: '2027-01-01T10:00:00Z'
    }
  ];

  const analytics = computeEvaluationAnalytics(sampleHistoryRows);
  assert.equal(analytics.totalTests, 3);
  assert.equal(analytics.averagePercentage, 75.0);
  assert.equal(analytics.latestPercentage, 85.0);
  assert.equal(analytics.improvementDelta, 20.0, 'Latest (85%) minus earliest (65%) = +20.0%');
  assert.equal(analytics.sectionTrend.length, 3);
  // Chronological trend order: eval-1 -> eval-2 -> eval-3
  assert.deepEqual(
    analytics.sectionTrend.map(pt => pt.id),
    ['eval-1', 'eval-2', 'eval-3']
  );
  assert.equal(analytics.sectionTrend[0].sectionAPct, 70.0);
  assert.equal(analytics.sectionTrend[0].sectionBPct, 60.0);
  assert.equal(analytics.sectionTrend[2].sectionAPct, 90.0);
  assert.equal(analytics.sectionTrend[2].sectionBPct, 80.0);

  // Top repeated mistake is units_diagram (2 + 3 + 1 = 6 across 3 tests)
  assert.equal(analytics.repeatedMistakes[0].type, 'units_diagram');
  assert.equal(analytics.repeatedMistakes[0].totalCount, 6);
  assert.equal(analytics.repeatedMistakes[0].affectedTests, 3);

  // Top recurring weak chapter is Calorimetry (3 tests)
  assert.equal(analytics.recurringWeakChapters[0].chapter, 'Calorimetry');
  assert.equal(analytics.recurringWeakChapters[0].count, 3);

  // Verify GET /api/ai-evaluate returns analytics + wallet + quota end-to-end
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
  assert.equal(getJson.wallet.evalCredits, 9);
  assert.equal(getJson.analytics.improvementDelta, 20.0);

  // 6b. SQL Migration & Security Audit
  const sqlPath = path.join(ROOT_DIR, 'supabase', 'ai_evaluator_and_credits.sql');
  assert.equal(fs.existsSync(sqlPath), true);
  const sql = fs.readFileSync(sqlPath, 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.ai_script_evaluations/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.ai_eval_usage/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.user_ai_credits/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.billing_orders/i);
  assert.match(sql, /pg_column_size\(evaluation_json\)\s*<=\s*262144/i);
  assert.match(sql, /REVOKE ALL ON FUNCTION public\.fulfill_billing_order\(text,\s*text\)\s+FROM PUBLIC,\s*anon,\s*authenticated/i);
  assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.fulfill_billing_order\(text,\s*text\)\s+TO service_role/i);

  // 6c. Frontend Lightweight Mobile & XSS Safety Audit
  const evaluateHtml = fs.readFileSync(path.join(ROOT_DIR, 'evaluate.html'), 'utf8');
  const evaluateJs = fs.readFileSync(path.join(ROOT_DIR, 'js', 'evaluate.js'), 'utf8');
  assert.equal(evaluateHtml.includes('worldTreeCanvas'), false, '/evaluate must omit background World Tree canvas for low-RAM mobile stability');
  assert.equal(evaluateHtml.includes('world-tree-canvas.js'), false);
  assert.equal(evaluateHtml.includes('checkout.razorpay.com'), false, 'Must NOT load external Razorpay checkout script (CSP invariance)');
  assert.doesNotMatch(evaluateJs, /\.innerHTML\s*=/, 'js/evaluate.js must never assign innerHTML');
  assert.doesNotMatch(evaluateJs, /insertAdjacentHTML/, 'js/evaluate.js must never use insertAdjacentHTML');

  // 6d. Local server.js route parity smoke check
  const { server } = require('../server.js');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const pageRes = await fetch(`${baseUrl}/evaluate`, { method: 'GET' });
    assert.equal(pageRes.status, 200);
    const pageHtml = await pageRes.text();
    assert.ok(pageHtml.includes('id="evalReportSection"'));

    const evalUnauth = await fetch(`${baseUrl}/api/ai-evaluate`, { method: 'GET' });
    assert.equal(evalUnauth.status, 401);

    const billingUnauth = await fetch(`${baseUrl}/api/billing/status`, { method: 'GET' });
    assert.equal(billingUnauth.status, 401);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
