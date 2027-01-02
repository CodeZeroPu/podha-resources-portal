/**
 * Cloudflare Pages Function: GET /api/billing/status
 * Returns non-secret Starter Pack availability & authenticated user's AI credit wallet.
 */

import {
  STARTER_47_PACK,
  jsonResponse,
  resolveSupabaseServiceRoleConfig
} from '../../_shared.js';
import {
  extractBearerToken,
  fetchUserAiWallet,
  resolveSupabaseBackendConfig,
  verifySupabaseUser
} from '../ai-paper.js';

export async function handleBillingStatusRequest(request, env = {}, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const method = String((request && request.method) || 'GET').toUpperCase();

  if (method !== 'GET') {
    return jsonResponse(
      { error: 'Method not allowed. Use GET.' },
      405,
      { Allow: 'GET, OPTIONS' }
    );
  }

  const accessToken = extractBearerToken(request);
  if (!accessToken) {
    return jsonResponse({ error: 'Sign in required to view AI pack status.' }, 401);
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
    return jsonResponse({ error: 'Sign in required to view AI pack status.' }, 401);
  }

  const keyId = String((env && env.RAZORPAY_KEY_ID) || '').trim();
  const keySecret = String((env && env.RAZORPAY_KEY_SECRET) || '').trim();
  const serviceConfig = resolveSupabaseServiceRoleConfig(env);
  const checkoutEnabled = Boolean(keyId && keySecret && serviceConfig);

  const wallet = await fetchUserAiWallet(accessToken, sbConfig, fetchImpl);

  return jsonResponse({
    ok: true,
    checkoutEnabled,
    pack: STARTER_47_PACK,
    wallet
  });
}

export async function onRequestGet(context) {
  return handleBillingStatusRequest(context.request, context.env || {});
}
