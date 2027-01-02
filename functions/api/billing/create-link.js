/**
 * Cloudflare Pages Function: POST /api/billing/create-link
 * Creates a server-locked ₹47 Razorpay Hosted Payment Link (UPI-first, zero client checkout SDK)
 * and logs a 'created' order in public.billing_orders with automated 20% AI reserve accounting.
 */

import {
  STARTER_47_PACK,
  getRequestOrigin,
  jsonResponse,
  resolveSupabaseServiceRoleConfig,
  sanitizeErrorMessage
} from '../../_shared.js';
import {
  extractBearerToken,
  resolveSupabaseBackendConfig,
  verifySupabaseUser
} from '../ai-paper.js';

function resolveCallbackOrigin(request, env = {}) {
  const base = String((env && env.BASE_URL) || '').trim().replace(/\/+$/, '');
  if (base) {
    try {
      const parsed = new URL(base);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return parsed.origin;
      }
    } catch {}
  }
  const reqOrigin = getRequestOrigin(request);
  if (reqOrigin) return reqOrigin;
  return 'https://icse-podha.pages.dev';
}

export async function handleBillingCreateLinkRequest(request, env = {}, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const method = String((request && request.method) || 'POST').toUpperCase();

  if (method !== 'POST') {
    return jsonResponse(
      { error: 'Method not allowed. Use POST.' },
      405,
      { Allow: 'POST, OPTIONS' }
    );
  }

  const accessToken = extractBearerToken(request);
  if (!accessToken) {
    return jsonResponse({ error: 'Sign in required to purchase the Board Starter Pack.' }, 401);
  }

  const sbConfig = resolveSupabaseBackendConfig(env);
  if (!sbConfig) {
    return jsonResponse({ error: 'Supabase authentication is not configured on this host.' }, 503);
  }

  let verifiedUser = null;
  try {
    verifiedUser = await verifySupabaseUser(accessToken, sbConfig, fetchImpl);
  } catch {
    return jsonResponse({ error: 'Unable to reach authentication service.' }, 502);
  }

  if (!verifiedUser) {
    return jsonResponse({ error: 'Sign in required to purchase the Board Starter Pack.' }, 401);
  }

  const keyId = String((env && env.RAZORPAY_KEY_ID) || '').trim();
  const keySecret = String((env && env.RAZORPAY_KEY_SECRET) || '').trim();
  const serviceConfig = resolveSupabaseServiceRoleConfig(env);

  if (!keyId || !keySecret || !serviceConfig) {
    return jsonResponse(
      {
        error: 'Online Starter Pack checkout is activating soon.',
        checkoutEnabled: false
      },
      503
    );
  }

  let safeReturnPath = '/evaluate';
  try {
    const rawBody = await request.text();
    if (rawBody) {
      const parsed = JSON.parse(rawBody);
      if (parsed && (parsed.returnPath === '/papers' || parsed.returnPath === '/evaluate')) {
        safeReturnPath = parsed.returnPath;
      }
    }
  } catch {}

  const callbackOrigin = resolveCallbackOrigin(request, env);
  const callbackUrl = `${callbackOrigin}${safeReturnPath}?payment=success`;
  const basicCredentials = btoa(`${keyId}:${keySecret}`);

  let rzpData = null;
  try {
    const rzpRes = await fetchImpl('https://api.razorpay.com/v1/payment_links', {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basicCredentials}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify({
        amount: STARTER_47_PACK.amountPaise,
        currency: STARTER_47_PACK.currency,
        accept_partial: false,
        description: 'ICSE PoDha Starter Pack (20 AI Papers + 10 Script Checks)',
        notes: {
          user_id: verifiedUser.id,
          pack_id: STARTER_47_PACK.id
        },
        callback_url: callbackUrl,
        callback_method: 'get'
      })
    });

    if (!rzpRes.ok) {
      const errText = await rzpRes.text().catch(() => '');
      console.error('[Billing] Razorpay payment_links error:', sanitizeErrorMessage(errText.slice(0, 200)));
      return jsonResponse(
        { error: 'Unable to create UPI payment link right now. Please try again shortly.' },
        502
      );
    }

    rzpData = await rzpRes.json().catch(() => null);
  } catch {
    return jsonResponse(
      { error: 'Payment gateway connection failed. Please try again shortly.' },
      502
    );
  }

  const paymentLinkId = rzpData && typeof rzpData.id === 'string' ? rzpData.id.trim() : '';
  const shortUrl = rzpData && typeof rzpData.short_url === 'string' ? rzpData.short_url.trim() : '';

  if (!paymentLinkId || !/^https:\/\//i.test(shortUrl)) {
    return jsonResponse(
      { error: 'Received an invalid payment link from gateway.' },
      502
    );
  }

  // Persist order in public.billing_orders via SUPABASE_SERVICE_ROLE_KEY BEFORE redirecting user
  try {
    const orderRes = await fetchImpl(`${serviceConfig.supabaseUrl}/rest/v1/billing_orders`, {
      method: 'POST',
      headers: {
        apikey: serviceConfig.serviceRoleKey,
        Authorization: `Bearer ${serviceConfig.serviceRoleKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        Prefer: 'return=minimal'
      },
      body: JSON.stringify({
        user_id: verifiedUser.id,
        pack_id: STARTER_47_PACK.id,
        amount_paise: STARTER_47_PACK.amountPaise,
        gateway_fee_est_paise: STARTER_47_PACK.gatewayFeeEstPaise,
        ai_reserve_paise: STARTER_47_PACK.aiReservePaise,
        net_profit_est_paise: STARTER_47_PACK.netProfitEstPaise,
        paper_credits_granted: STARTER_47_PACK.paperCredits,
        eval_credits_granted: STARTER_47_PACK.evalCredits,
        razorpay_payment_link_id: paymentLinkId,
        status: 'created'
      })
    });

    if (!orderRes.ok) {
      return jsonResponse(
        { error: 'Could not register billing order. Ensure supabase/ai_evaluator_and_credits.sql is applied.' },
        502
      );
    }
  } catch {
    return jsonResponse(
      { error: 'Failed to save billing order before redirect. Please try again.' },
      502
    );
  }

  return jsonResponse({
    ok: true,
    checkoutUrl: shortUrl,
    paymentLinkId,
    pack: STARTER_47_PACK
  });
}

export async function onRequestPost(context) {
  return handleBillingCreateLinkRequest(context.request, context.env || {});
}
