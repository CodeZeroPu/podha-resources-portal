#!/usr/bin/env node
/**
 * Offline Unit & Security Verification Suite for CISCE Auto Test Paper Generator
 *
 * Strictly offline (ZERO live Gemini or Supabase network calls).
 * Verifies:
 *  1. Missing / malformed / invalid Bearer token returns 401 (never trusts client user_id).
 *  2. Valid user + shared/personal cache hit returns cached paper (200, cached: true) WITHOUT
 *     consuming daily fresh quota or triggering the 20-second cooldown.
 *  3. Quota exhaustion returns 429 across all 4 daily limit overrides:
 *     - 3/day per-user fresh cap (midnight IST reset)
 *     - 1/day per-user fresh 80-mark full paper sub-cap
 *     - 20-second per-user cooldown (with retryAfterSeconds & Retry-After header)
 *     - 300/day site-wide global circuit breaker
 *  4. Gemini HTTP 404 / 503 triggers ordered model fallback across
 *     [env.GEMINI_MODEL, 'gemini-3.5-flash-lite', 'gemini-3.8-flash', 'gemini-3.6-flash']
 *     and generationConfig omits temperature, topP, topK, and candidateCount.
 *  5. Strict CISCE schema validation rejects malformed AI JSON cleanly before DB insert.
 *  6. SQL migration, CSP invariance, XSS-safe DOM rendering, and local server.js parity.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  DAILY_FRESH_LIMIT,
  DAILY_FULL_80_LIMIT,
  GLOBAL_DAILY_LIMIT,
  COOLDOWN_SECONDS,
  buildAiPaperCacheKey,
  buildCiscePaperPrompt,
  validateAiPaperRequest,
  validateGeneratedPaperSchema,
  resolveGeminiModelChain,
  handleAiPaperRequest
} from '../functions/api/ai-paper.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);

const TEST_ENV = Object.freeze({
  SUPABASE_URL: 'https://podhaunit.supabase.co',
  SUPABASE_ANON_KEY: 'sb_publishable_unit_test_safe_anon_key_12345',
  GEMINI_API_KEY: 'unit_test_placeholder_key_not_real',
  GEMINI_MODEL: 'gemini-custom-test-model'
});

const VERIFIED_USER_ID = '11111111-2222-4333-8444-555555555555';
const VALID_TOKEN = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.valid_unit_test_access_token';

function makeValidSamplePaper(overrides = {}) {
  return {
    title: 'ICSE Class X — Physics Practice Paper',
    subject: 'Physics',
    chapters: ['Force', 'Machines'],
    maxMarks: 40,
    durationMinutes: 75,
    difficulty: 'board',
    generalInstructions: [
      'Answers to this Paper must be written on the paper provided separately.',
      'You will not be allowed to write during the first 15 minutes.',
      'The intended marks for questions or parts of questions are given in brackets [ ].'
    ],
    sections: [
      {
        name: 'Section A',
        subtitle: 'Attempt all questions from this Section',
        marks: 20,
        questions: [
          {
            number: 'Question 1',
            marks: 5,
            type: 'mcq',
            stem: 'Choose the correct option:',
            subparts: [
              {
                label: '(i)',
                marks: 1,
                prompt: 'The SI unit of moment of force is:',
                options: ['(a) N', '(b) N m', '(c) J s', '(d) dyne'],
                markingScheme: 'Correct option: (b) N m. Moment of force = Force x perpendicular distance.'
              }
            ]
          }
        ]
      },
      {
        name: 'Section B',
        subtitle: 'Attempt any two questions from this Section',
        marks: 20,
        questions: [
          {
            number: 'Question 2',
            marks: 10,
            type: 'structured',
            stem: 'Answer the following:',
            subparts: [
              {
                label: '(i)',
                marks: 3,
                prompt: 'State the principle of moments.',
                markingScheme: 'In equilibrium, sum of anticlockwise moments equals sum of clockwise moments [3].'
              },
              {
                label: '(ii)',
                marks: 3,
                prompt: 'Define mechanical advantage of an ideal machine.',
                markingScheme: 'Ratio of load overcome to effort applied (MA = L / E) [3].'
              },
              {
                label: '(iii)',
                marks: 4,
                prompt: 'A crowbar of length 120 cm has its fulcrum at 20 cm from the load. Find its MA.',
                markingScheme: 'Effort arm = 100 cm, Load arm = 20 cm [2]; MA = 100 / 20 = 5 [2].'
              }
            ]
          }
        ]
      }
    ],
    ...overrides
  };
}

function jsonFetchResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...extraHeaders
    }
  });
}

test('1. Strict Auth Gate: missing, malformed, or unverified Bearer tokens return 401', async () => {
  let upstreamCalls = 0;
  const mockFetch = async (url, init = {}) => {
    upstreamCalls += 1;
    if (String(url).endsWith('/auth/v1/user')) {
      const auth = init.headers && (init.headers.Authorization || init.headers.authorization);
      if (auth === `Bearer ${VALID_TOKEN}`) {
        return jsonFetchResponse({ id: VERIFIED_USER_ID, aud: 'authenticated' }, 200);
      }
      return jsonFetchResponse({ message: 'Invalid JWT' }, 401);
    }
    throw new Error(`Unexpected upstream call: ${url}`);
  };

  // 1a. Missing Authorization header on GET
  const resNoHeader = await handleAiPaperRequest(
    new Request('https://icse-podha.pages.dev/api/ai-paper', { method: 'GET' }),
    TEST_ENV,
    { fetchImpl: mockFetch }
  );
  assert.equal(resNoHeader.status, 401);
  const bodyNoHeader = await resNoHeader.json();
  assert.equal(bodyNoHeader.error, 'Sign in required to use the CISCE Test Paper Generator.');
  assert.equal(upstreamCalls, 0, 'Should reject missing header before making any upstream request');

  // 1b. Malformed non-Bearer Authorization header on POST
  const resBasic = await handleAiPaperRequest(
    new Request('https://icse-podha.pages.dev/api/ai-paper', {
      method: 'POST',
      headers: {
        Authorization: 'Basic dXNlcjpwYXNz',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        user_id: VERIFIED_USER_ID,
        subject: 'Physics',
        chapters: ['Force'],
        marks: 20,
        difficulty: 'board'
      })
    }),
    TEST_ENV,
    { fetchImpl: mockFetch }
  );
  assert.equal(resBasic.status, 401);
  assert.equal(upstreamCalls, 0);

  // 1c. Forged/expired Bearer token rejected by Supabase /auth/v1/user
  const resExpired = await handleAiPaperRequest(
    new Request('https://icse-podha.pages.dev/api/ai-paper', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer forged_or_expired_jwt_token_value_123456',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        user_id: VERIFIED_USER_ID,
        subject: 'Physics',
        chapters: ['Force'],
        marks: 40,
        difficulty: 'board'
      })
    }),
    TEST_ENV,
    { fetchImpl: mockFetch }
  );
  assert.equal(resExpired.status, 401);
  assert.equal(upstreamCalls, 1, 'Only /auth/v1/user should be contacted');
});

test('2. Unlimited Cache Hit: returns cached paper (200) without consuming quota or calling Gemini', async () => {
  // Deterministic cache key invariance across chapter order & casing
  const keyA = buildAiPaperCacheKey({
    subject: '  Physics ',
    chapters: ['Machines', 'Force'],
    marks: 40,
    difficulty: 'board'
  });
  const keyB = buildAiPaperCacheKey({
    subject: 'physics',
    chapters: ['force', '  machines  '],
    marks: 40,
    difficulty: 'BOARD'
  });
  assert.equal(keyA, keyB);
  assert.equal(keyA, 'physics|force,machines|40|board');

  const cachedPaper = makeValidSamplePaper();
  const cachedRowId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  let consumeRpcCalled = false;
  let geminiCalled = false;

  const mockFetch = async (rawUrl) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) {
      return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    }
    if (url.includes('/rest/v1/ai_generated_papers?cache_key=eq.')) {
      return jsonFetchResponse([
        {
          id: cachedRowId,
          cache_key: keyA,
          subject: 'Physics',
          chapters: ['Force', 'Machines'],
          marks: 40,
          difficulty: 'board',
          paper_json: cachedPaper,
          created_at: '2027-01-02T05:00:00Z'
        }
      ]);
    }
    if (url.endsWith('/rest/v1/rpc/get_ai_paper_quota')) {
      // Simulate user who already used all 3/3 fresh papers and is on cooldown: cache MUST still succeed!
      return jsonFetchResponse({
        allowed: false,
        used: 3,
        remaining: 0,
        limit: 3,
        fullUsed: 1,
        fullRemaining: 0,
        fullLimit: 1,
        retryAfterSeconds: 15,
        globalUsed: 300,
        globalLimit: 300,
        globalExhausted: true
      });
    }
    if (url.endsWith('/rest/v1/rpc/consume_ai_paper_quota')) {
      consumeRpcCalled = true;
      throw new Error('consume_ai_paper_quota must NOT be called on a cache hit');
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      geminiCalled = true;
      throw new Error('Gemini API must NOT be called on a cache hit');
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const res = await handleAiPaperRequest(
    new Request('https://icse-podha.pages.dev/api/ai-paper', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        subject: 'Physics',
        chapters: ['Machines', 'Force'],
        marks: 40,
        difficulty: 'board',
        forceFresh: false
      })
    }),
    TEST_ENV,
    { fetchImpl: mockFetch }
  );

  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.equal(payload.cached, true);
  assert.equal(payload.paperId, cachedRowId);
  assert.equal(payload.paper.title, cachedPaper.title);
  assert.equal(payload.quota.remaining, 0);
  assert.equal(consumeRpcCalled, false);
  assert.equal(geminiCalled, false);
});

test('3. Daily Limit Overrides: 3/day cap, 1/day 80-mark sub-cap, 20s cooldown, and 300/day global circuit breaker return 429', async () => {
  assert.equal(DAILY_FRESH_LIMIT, 3);
  assert.equal(DAILY_FULL_80_LIMIT, 1);
  assert.equal(GLOBAL_DAILY_LIMIT, 300);
  assert.equal(COOLDOWN_SECONDS, 20);

  const scenarios = [
    {
      name: '3/day per-user cap',
      marks: 40,
      quotaRpcResponse: {
        allowed: false,
        reason: 'daily_limit',
        used: 3,
        remaining: 0,
        limit: 3,
        fullUsed: 0,
        fullRemaining: 1,
        fullLimit: 1,
        retryAfterSeconds: 0,
        globalUsed: 42,
        globalLimit: 300,
        globalExhausted: false
      },
      expectedMatch: /3 fresh papers reached/i,
      expectedRetryAfter: 0
    },
    {
      name: '1/day fresh 80-mark sub-cap',
      marks: 80,
      quotaRpcResponse: {
        allowed: false,
        reason: 'full_paper_limit',
        used: 1,
        remaining: 2,
        limit: 3,
        fullUsed: 1,
        fullRemaining: 0,
        fullLimit: 1,
        retryAfterSeconds: 0,
        globalUsed: 43,
        globalLimit: 300,
        globalExhausted: false
      },
      expectedMatch: /1 fresh 80-mark/i,
      expectedRetryAfter: 0
    },
    {
      name: '20-second per-user cooldown',
      marks: 20,
      quotaRpcResponse: {
        allowed: false,
        reason: 'cooldown',
        used: 1,
        remaining: 2,
        limit: 3,
        fullUsed: 0,
        fullRemaining: 1,
        fullLimit: 1,
        retryAfterSeconds: 14,
        globalUsed: 43,
        globalLimit: 300,
        globalExhausted: false
      },
      expectedMatch: /14s/i,
      expectedRetryAfter: 14
    },
    {
      name: '300/day global circuit breaker',
      marks: 40,
      quotaRpcResponse: {
        allowed: false,
        reason: 'global_cap',
        used: 0,
        remaining: 3,
        limit: 3,
        fullUsed: 0,
        fullRemaining: 1,
        fullLimit: 1,
        retryAfterSeconds: 0,
        globalUsed: 300,
        globalLimit: 300,
        globalExhausted: true
      },
      expectedMatch: /300 fresh papers\/day|pool/i,
      expectedRetryAfter: 0
    }
  ];

  for (const scenario of scenarios) {
    let geminiCalled = false;
    const mockFetch = async (rawUrl) => {
      const url = String(rawUrl);
      if (url.endsWith('/auth/v1/user')) {
        return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
      }
      if (url.endsWith('/rest/v1/rpc/consume_ai_paper_quota')) {
        return jsonFetchResponse(scenario.quotaRpcResponse, 200);
      }
      if (url.endsWith('/rest/v1/rpc/consume_paid_paper_credit')) {
        return jsonFetchResponse({
          allowed: false,
          source: 'none',
          reason: 'no_credits',
          paperCredits: 0,
          evalCredits: 0,
          retryAfterSeconds: 0
        }, 200);
      }
      if (url.includes('generativelanguage.googleapis.com')) {
        geminiCalled = true;
        throw new Error('Gemini must never be called when quota is denied');
      }
      throw new Error(`Unexpected URL in ${scenario.name}: ${url}`);
    };

    const res = await handleAiPaperRequest(
      new Request('https://icse-podha.pages.dev/api/ai-paper', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${VALID_TOKEN}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          subject: 'Chemistry',
          chapters: ['Periodic Table & Properties'],
          marks: scenario.marks,
          difficulty: 'competency',
          forceFresh: true
        })
      }),
      TEST_ENV,
      { fetchImpl: mockFetch }
    );

    assert.equal(res.status, 429, `${scenario.name} should return 429`);
    const body = await res.json();
    assert.match(body.error, scenario.expectedMatch, `${scenario.name} error message mismatch`);
    assert.equal(body.retryAfterSeconds, scenario.expectedRetryAfter);
    if (scenario.expectedRetryAfter > 0) {
      assert.equal(res.headers.get('Retry-After'), String(scenario.expectedRetryAfter));
    }
    assert.equal(geminiCalled, false, `${scenario.name} must not invoke Gemini`);
  }
});

test('4. Gemini 404/503 Model Fallback & Strict generationConfig (responseMimeType only)', async () => {
  const chain = resolveGeminiModelChain(TEST_ENV);
  assert.deepEqual(chain, [
    'gemini-custom-test-model',
    'gemini-3.5-flash-lite',
    'gemini-3.8-flash',
    'gemini-3.6-flash'
  ]);

  const attemptedModels = [];
  const capturedConfigs = [];
  let insertedRow = null;
  const freshPaper = makeValidSamplePaper({
    subject: 'Physics',
    maxMarks: 40,
    difficulty: 'tough_prelim'
  });

  const mockFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) {
      return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    }
    if (url.includes('/rest/v1/ai_generated_papers?cache_key=eq.')) {
      return jsonFetchResponse([], 200);
    }
    if (url.endsWith('/rest/v1/rpc/consume_ai_paper_quota')) {
      return jsonFetchResponse({
        allowed: true,
        reason: 'ok',
        used: 1,
        remaining: 2,
        limit: 3,
        fullUsed: 0,
        fullRemaining: 1,
        fullLimit: 1,
        retryAfterSeconds: 0,
        globalUsed: 12,
        globalLimit: 300,
        globalExhausted: false
      });
    }
    if (url.includes('generativelanguage.googleapis.com/v1beta/models/')) {
      const modelMatch = url.match(/\/models\/([^:?]+):generateContent/);
      const modelName = modelMatch ? decodeURIComponent(modelMatch[1]) : 'unknown';
      attemptedModels.push(modelName);

      const parsedReq = JSON.parse(init.body);
      capturedConfigs.push(parsedReq.generationConfig);

      // Simulate 404 on custom model, 503 on gemini-3.5-flash-lite, success on gemini-3.8-flash
      if (modelName === 'gemini-custom-test-model') {
        return jsonFetchResponse({ error: { code: 404, message: 'Model not found' } }, 404);
      }
      if (modelName === 'gemini-3.5-flash-lite') {
        return jsonFetchResponse({ error: { code: 503, message: 'Model temporarily overloaded' } }, 503);
      }
      return jsonFetchResponse({
        candidates: [
          {
            content: {
              parts: [{ text: JSON.stringify(freshPaper) }]
            }
          }
        ]
      });
    }
    if (url.endsWith('/rest/v1/ai_generated_papers') && init.method === 'POST') {
      insertedRow = JSON.parse(init.body);
      return jsonFetchResponse([{ id: '99999999-8888-4777-8666-555555555555' }], 201);
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const res = await handleAiPaperRequest(
    new Request('https://icse-podha.pages.dev/api/ai-paper', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        subject: 'Physics',
        chapters: ['Force', 'Machines'],
        marks: 40,
        difficulty: 'tough_prelim',
        forceFresh: false
      })
    }),
    TEST_ENV,
    { fetchImpl: mockFetch }
  );

  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.cached, false);
  assert.equal(data.modelUsed, 'gemini-3.8-flash');
  assert.equal(data.paperId, '99999999-8888-4777-8666-555555555555');

  assert.deepEqual(attemptedModels, [
    'gemini-custom-test-model',
    'gemini-3.5-flash-lite',
    'gemini-3.8-flash'
  ]);

  // Strictly verify generationConfig sends ONLY responseMimeType & maxOutputTokens (4096 for 40m), omitting temperature/topP/topK/candidateCount
  assert.equal(capturedConfigs.length, 3);
  for (const cfg of capturedConfigs) {
    assert.deepEqual(cfg, { responseMimeType: 'application/json', maxOutputTokens: 4096 });
    assert.equal('temperature' in cfg, false);
    assert.equal('topP' in cfg, false);
    assert.equal('topK' in cfg, false);
    assert.equal('candidateCount' in cfg, false);
  }

  assert.ok(insertedRow, 'Validated paper should be inserted into ai_generated_papers');
  assert.equal(insertedRow.created_by, VERIFIED_USER_ID);
  assert.equal(insertedRow.marks, 40);
  assert.equal(insertedRow.difficulty, 'tough_prelim');
});

test('4b. Starter Pack Paid Paper Credit Fallback: unlocks 80-mark paper (maxOutputTokens: 6144), routes to GEMINI_PAID_API_KEY, and auto-refunds on failure', async () => {
  const paidEnv = {
    ...TEST_ENV,
    GEMINI_PAID_API_KEY: 'unit_test_paid_tier_key_placeholder'
  };
  const deductionId = '12345678-1234-4123-8123-123456789abc';
  const full80Paper = makeValidSamplePaper({
    maxMarks: 80,
    durationMinutes: 120
  });

  let usedApiKeyUrl = '';
  let captured80Config = null;
  let finalizedDeductionId = null;

  const successMockFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) {
      return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    }
    if (url.endsWith('/rest/v1/rpc/consume_ai_paper_quota')) {
      return jsonFetchResponse({
        allowed: false,
        reason: 'full_paper_limit',
        used: 1,
        remaining: 2,
        limit: 3,
        fullUsed: 1,
        fullRemaining: 0,
        fullLimit: 1,
        retryAfterSeconds: 0
      });
    }
    if (url.endsWith('/rest/v1/rpc/consume_paid_paper_credit')) {
      return jsonFetchResponse({
        allowed: true,
        source: 'paid',
        reason: 'ok',
        paperCredits: 19,
        evalCredits: 10,
        retryAfterSeconds: 0,
        deductionId
      });
    }
    if (url.includes('generativelanguage.googleapis.com/v1beta/models/')) {
      usedApiKeyUrl = url;
      captured80Config = JSON.parse(init.body).generationConfig;
      return jsonFetchResponse({
        candidates: [{ content: { parts: [{ text: JSON.stringify(full80Paper) }] } }]
      });
    }
    if (url.endsWith('/rest/v1/rpc/finalize_ai_credit_deduction')) {
      finalizedDeductionId = JSON.parse(init.body).p_deduction_id;
      return jsonFetchResponse({ finalized: true });
    }
    if (url.endsWith('/rest/v1/ai_generated_papers') && init.method === 'POST') {
      return jsonFetchResponse([{ id: '77777777-8888-4777-8666-555555555555' }], 201);
    }
    throw new Error(`Unexpected URL in paid paper test: ${url}`);
  };

  const resPaid = await handleAiPaperRequest(
    new Request('https://icse-podha.pages.dev/api/ai-paper', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        subject: 'Physics',
        chapters: ['Force', 'Machines'],
        marks: 80,
        difficulty: 'board',
        forceFresh: true
      })
    }),
    paidEnv,
    { fetchImpl: successMockFetch }
  );

  assert.equal(resPaid.status, 200);
  const paidJson = await resPaid.json();
  assert.equal(paidJson.billingSource, 'paid');
  assert.equal(paidJson.quota.paperCredits, 19);
  assert.ok(usedApiKeyUrl.includes('key=unit_test_paid_tier_key_placeholder'), 'Paid credit call must route to GEMINI_PAID_API_KEY');
  assert.deepEqual(captured80Config, { responseMimeType: 'application/json', maxOutputTokens: 6144 });
  assert.equal(finalizedDeductionId, deductionId);

  // Verify auto-refund if Gemini fails on a paid paper credit
  let refundedId = null;
  const failMockFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    if (url.endsWith('/rest/v1/rpc/consume_ai_paper_quota')) {
      return jsonFetchResponse({ allowed: false, reason: 'daily_limit', used: 3, remaining: 0, limit: 3, retryAfterSeconds: 0 });
    }
    if (url.endsWith('/rest/v1/rpc/consume_paid_paper_credit')) {
      return jsonFetchResponse({ allowed: true, source: 'paid', reason: 'ok', paperCredits: 18, evalCredits: 10, deductionId });
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      return jsonFetchResponse({ error: { code: 500, message: 'Internal failure' } }, 500);
    }
    if (url.endsWith('/rest/v1/rpc/refund_ai_credit')) {
      refundedId = JSON.parse(init.body).p_deduction_id;
      return jsonFetchResponse({ refunded: true });
    }
    throw new Error(`Unexpected URL in paid refund test: ${url}`);
  };

  const resFail = await handleAiPaperRequest(
    new Request('https://icse-podha.pages.dev/api/ai-paper', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        subject: 'Physics',
        chapters: ['Force'],
        marks: 40,
        difficulty: 'board',
        forceFresh: true
      })
    }),
    paidEnv,
    { fetchImpl: failMockFetch }
  );

  assert.equal(resFail.status, 502);
  const failBody = await resFail.json();
  assert.equal(failBody.creditRefunded, true);
  assert.equal(refundedId, deductionId);
  assert.equal(failBody.quota.paperCredits, 19);
});

test('5. Strict Schema & Request Validation rejects malformed AI JSON cleanly before DB persistence', async () => {
  // Input validator guards
  assert.equal(validateAiPaperRequest({ subject: 'Physics', chapters: [], marks: 40, difficulty: 'board' }).ok, false);
  assert.equal(validateAiPaperRequest({ subject: 'Physics', chapters: ['Force'], marks: 50, difficulty: 'board' }).ok, false);
  assert.equal(validateAiPaperRequest({ subject: 'Physics', chapters: ['Force'], marks: 40, difficulty: 'olympiad' }).ok, false);
  const sixteenChapters = Array.from({ length: 16 }, (_, i) => `Chapter ${i + 1}`);
  assert.equal(validateAiPaperRequest({ subject: 'Physics', chapters: sixteenChapters, marks: 40, difficulty: 'board' }).ok, false);

  // Direct schema validation guards
  assert.equal(validateGeneratedPaperSchema(null).ok, false);
  assert.equal(validateGeneratedPaperSchema(makeValidSamplePaper({ sections: [] })).ok, false);
  assert.equal(validateGeneratedPaperSchema(makeValidSamplePaper({ maxMarks: 80 }), { expectedMarks: 40 }).ok, false);

  const missingMarkingScheme = makeValidSamplePaper();
  missingMarkingScheme.sections[0].questions[0].subparts[0].markingScheme = '';
  assert.equal(validateGeneratedPaperSchema(missingMarkingScheme).ok, false);

  const mcqMissingOptions = makeValidSamplePaper();
  delete mcqMissingOptions.sections[0].questions[0].subparts[0].options;
  assert.equal(validateGeneratedPaperSchema(mcqMissingOptions).ok, false);

  // End-to-end handler rejects malformed AI JSON without inserting into PostgREST
  let dbInsertCalled = false;
  const mockFetch = async (rawUrl, init = {}) => {
    const url = String(rawUrl);
    if (url.endsWith('/auth/v1/user')) {
      return jsonFetchResponse({ id: VERIFIED_USER_ID }, 200);
    }
    if (url.endsWith('/rest/v1/rpc/consume_ai_paper_quota')) {
      return jsonFetchResponse({
        allowed: true,
        used: 1,
        remaining: 2,
        limit: 3,
        fullUsed: 0,
        fullRemaining: 1,
        fullLimit: 1,
        retryAfterSeconds: 0
      });
    }
    if (url.includes('generativelanguage.googleapis.com')) {
      return jsonFetchResponse({
        candidates: [
          {
            content: {
              parts: [{ text: JSON.stringify({ title: 'Broken Paper Without Sections', maxMarks: 40 }) }]
            }
          }
        ]
      });
    }
    if (url.endsWith('/rest/v1/ai_generated_papers') && init.method === 'POST') {
      dbInsertCalled = true;
      return jsonFetchResponse([], 201);
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  const res = await handleAiPaperRequest(
    new Request('https://icse-podha.pages.dev/api/ai-paper', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${VALID_TOKEN}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        subject: 'Physics',
        chapters: ['Force'],
        marks: 40,
        difficulty: 'board',
        forceFresh: true
      })
    }),
    TEST_ENV,
    { fetchImpl: mockFetch }
  );

  assert.equal(res.status, 502);
  assert.equal(dbInsertCalled, false, 'Malformed AI JSON must never be saved into ai_generated_papers');
});

test('6. Dedicated /papers Separation, Unicode Notation, Print CSS, Cache-Busting & Local Parity', async () => {
  // 6a. SQL Migration invariants
  const sqlPath = path.join(ROOT_DIR, 'supabase', 'ai_paper_generator.sql');
  assert.equal(fs.existsSync(sqlPath), true, 'supabase/ai_paper_generator.sql must exist');
  const sql = fs.readFileSync(sqlPath, 'utf8');
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.ai_generated_papers/i);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS public\.ai_paper_usage/i);
  assert.match(sql, /full_paper_count\s+integer\s+NOT NULL\s+DEFAULT\s+0/i);
  assert.match(sql, /last_generated_at\s+timestamptz/i);
  assert.match(sql, /Asia\/Kolkata/);
  assert.match(sql, /p_daily_limit\s+integer\s+DEFAULT\s+3/i);
  assert.match(sql, /p_full_limit\s+integer\s+DEFAULT\s+1/i);
  assert.match(sql, /p_global_limit\s+integer\s+DEFAULT\s+300/i);
  assert.match(sql, /p_cooldown_seconds\s+integer\s+DEFAULT\s+20/i);
  assert.match(sql, /GRANT SELECT ON public\.ai_paper_usage TO authenticated;/i);
  assert.doesNotMatch(sql, /GRANT\s+[^;]*(INSERT|UPDATE)[^;]*ON\s+public\.ai_paper_usage\s+TO\s+authenticated/i);

  // 6b. Dedicated /papers route separation + XSS-Safe DOM audit on js/papers.js
  const papersHtml = fs.readFileSync(path.join(ROOT_DIR, 'papers.html'), 'utf8');
  const prepHtml = fs.readFileSync(path.join(ROOT_DIR, 'prep.html'), 'utf8');
  const papersJs = fs.readFileSync(path.join(ROOT_DIR, 'js', 'papers.js'), 'utf8');
  const prepJs = fs.readFileSync(path.join(ROOT_DIR, 'js', 'prep.js'), 'utf8');

  assert.ok(papersHtml.includes('id="aiPaperSheet"'), 'papers.html must render #aiPaperSheet');
  assert.ok(papersHtml.includes('class="prep-switcher'), 'papers.html must include 2-tab switcher');
  assert.ok(prepHtml.includes('class="prep-switcher'), 'prep.html must include 2-tab switcher');
  assert.equal(prepHtml.includes('id="ciscePaperStudioSection"'), false, 'prep.html must stay clean without embedded studio');
  assert.equal(prepJs.includes('requestAiPaperGeneration'), false, 'js/prep.js must stay clean without AI paper generator logic');

  assert.doesNotMatch(papersJs, /\.innerHTML\s*=/, 'js/papers.js must never assign innerHTML');
  assert.doesNotMatch(papersJs, /insertAdjacentHTML/, 'js/papers.js must never use insertAdjacentHTML');
  assert.ok(papersJs.includes("classList.add('is-printing-paper')"), 'js/papers.js must toggle is-printing-paper during print');

  // 6c. Unicode Science/Math notation prompt & section mark deduplication
  const samplePrompt = buildCiscePaperPrompt({
    subject: 'Chemistry',
    chapters: ['Electrolysis', 'Study of Compounds: Ammonia'],
    marks: 80,
    difficulty: 'board'
  });
  assert.ok(samplePrompt.includes('H₂SO₄') && samplePrompt.includes('NH₄⁺') && samplePrompt.includes('Cu²⁺') && samplePrompt.includes('SO₄²⁻'));
  assert.ok(samplePrompt.includes('X₂O₃') && samplePrompt.includes('x²') && samplePrompt.includes('10⁻³'));

  const dupSectionCheck = validateGeneratedPaperSchema(
    makeValidSamplePaper({
      sections: [
        {
          name: 'Section A (20 Marks)',
          subtitle: 'Attempt all questions from this Section (20 Marks)',
          marks: 20,
          questions: makeValidSamplePaper().sections[0].questions
        }
      ]
    })
  );
  assert.equal(dupSectionCheck.ok, true);
  assert.equal(dupSectionCheck.paper.sections[0].name, 'Section A');
  assert.equal(dupSectionCheck.paper.sections[0].subtitle, 'Attempt all questions from this Section');

  // 6d. Print & 2-column CSS audit + Built public/ cache-busting check
  const appCss = fs.readFileSync(path.join(ROOT_DIR, 'css', 'app.css'), 'utf8');
  assert.match(appCss, /@page\s*\{\s*size:\s*A4;/);
  assert.match(appCss, /body\.is-printing-paper/);
  assert.match(appCss, /\.paper-subpart-top\s*\{[\s\S]*?grid-template-columns:\s*minmax\(0,\s*1fr\)\s+auto/);

  const builtPapersPath = path.join(ROOT_DIR, 'public', 'papers.html');
  if (fs.existsSync(builtPapersPath)) {
    const builtPapersHtml = fs.readFileSync(builtPapersPath, 'utf8');
    assert.match(builtPapersHtml, /\/css\/app\.css\?v=[0-9a-f]{10}/, 'Built HTML must include content-hashed app.css query token');
    assert.match(builtPapersHtml, /\/js\/papers\.js\?v=[0-9a-f]{10}/, 'Built HTML must include content-hashed papers.js query token');
  }

  // 6e. CSP invariance check across functions/_middleware.js and server.js
  const middlewareSrc = fs.readFileSync(path.join(ROOT_DIR, 'functions', '_middleware.js'), 'utf8');
  const serverSrc = fs.readFileSync(path.join(ROOT_DIR, 'server.js'), 'utf8');
  assert.ok(middlewareSrc.includes('https://static.cloudflareinsights.com'));
  assert.ok(middlewareSrc.includes('https://cloudflareinsights.com'));
  assert.ok(serverSrc.includes('https://static.cloudflareinsights.com'));
  assert.ok(serverSrc.includes('https://cloudflareinsights.com'));

  // 6f. Local server.js /papers & /api/ai-paper parity smoke check on ephemeral port
  const { server } = require('../server.js');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const addr = server.address();
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    const papersPageRes = await fetch(`${baseUrl}/papers`, { method: 'GET' });
    assert.equal(papersPageRes.status, 200);
    const papersPageBody = await papersPageRes.text();
    assert.ok(papersPageBody.includes('id="aiPaperSheet"'));

    const unauthRes = await fetch(`${baseUrl}/api/ai-paper`, { method: 'GET' });
    assert.equal(unauthRes.status, 401);
    const unauthJson = await unauthRes.json();
    assert.equal(unauthJson.error, 'Sign in required to use the CISCE Test Paper Generator.');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
