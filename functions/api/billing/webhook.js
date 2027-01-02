/**
 * Cloudflare Pages Function: POST /api/billing/webhook
 * Verifies Razorpay HMAC-SHA256 webhook signature (Web Crypto constant-time comparison)
 * and fulfills Starter Pack credits idempotently via service_role RPC fulfill_billing_order.
 */

import {
  jsonResponse,
  resolveSupabaseServiceRoleConfig,
  verifyRazorpayWebhookSignature
} from '../../_shared.js';

const MAX_WEBHOOK_BODY_BYTES = 256 * 1024;

function extractPaymentLinkIdsFromEvent(payload) {
  const plEntity =
    payload &&
    payload.payload &&
    payload.payload.payment_link &&
    payload.payload.payment_link.entity;
  const payEntity =
    payload &&
    payload.payload &&
    payload.payload.payment &&
    payload.payload.payment.entity;
  const orderEntity =
    payload &&
    payload.payload &&
    payload.payload.order &&
    payload.payload.order.entity;

  const paymentLinkId =
    (plEntity && typeof plEntity.id === 'string' && plEntity.id.trim()) ||
    (orderEntity &&
      orderEntity.notes &&
      typeof orderEntity.notes.payment_link_id === 'string' &&
      orderEntity.notes.payment_link_id.trim()) ||
    (payEntity &&
      payEntity.notes &&
      typeof payEntity.notes.payment_link_id === 'string' &&
      payEntity.notes.payment_link_id.trim()) ||
    '';

  const razorpayPaymentId =
    (payEntity && typeof payEntity.id === 'string' && payEntity.id.trim()) || '';

  return { paymentLinkId, razorpayPaymentId };
}

export async function handleBillingWebhookRequest(request, env = {}, options = {}) {
  const fetchImpl = options.fetchImpl || fetch;
  const method = String((request && request.method) || 'POST').toUpperCase();

  if (method !== 'POST') {
    return jsonResponse(
      { error: 'Method not allowed. Use POST.' },
      405,
      { Allow: 'POST, OPTIONS' }
    );
  }

  const webhookSecret = String((env && env.RAZORPAY_WEBHOOK_SECRET) || '').trim();
  const serviceConfig = resolveSupabaseServiceRoleConfig(env);
  if (!webhookSecret || !serviceConfig) {
    return jsonResponse({ error: 'Billing webhook is not configured on this host.' }, 503);
  }

  let rawBody = '';
  try {
    rawBody = await request.text();
  } catch {
    return jsonResponse({ error: 'Unable to read webhook payload.' }, 400);
  }

  if (!rawBody || rawBody.length > MAX_WEBHOOK_BODY_BYTES) {
    return jsonResponse({ error: 'Invalid webhook payload length.' }, 400);
  }

  const signatureHeader = request.headers.get('x-razorpay-signature') || '';
  const validSignature = await verifyRazorpayWebhookSignature(rawBody, signatureHeader, webhookSecret);
  if (!validSignature) {
    return jsonResponse({ error: 'Invalid webhook signature.' }, 401);
  }

  let eventPayload = null;
  try {
    eventPayload = JSON.parse(rawBody);
  } catch {
    return jsonResponse({ error: 'Malformed JSON webhook body.' }, 400);
  }

  const eventType = String((eventPayload && eventPayload.event) || '').trim();
  if (eventType !== 'payment_link.paid' && eventType !== 'order.paid') {
    return jsonResponse({
      ok: true,
      ignored: true,
      event: eventType || 'unknown'
    });
  }

  const { paymentLinkId, razorpayPaymentId } = extractPaymentLinkIdsFromEvent(eventPayload);
  if (!paymentLinkId) {
    return jsonResponse({
      ok: true,
      ignored: true,
      event: eventType,
      reason: 'no_payment_link_id'
    });
  }

  const rpcRes = await fetchImpl(`${serviceConfig.supabaseUrl}/rest/v1/rpc/fulfill_billing_order`, {
    method: 'POST',
    headers: {
      apikey: serviceConfig.serviceRoleKey,
      Authorization: `Bearer ${serviceConfig.serviceRoleKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({
      p_payment_link_id: paymentLinkId,
      p_razorpay_payment_id: razorpayPaymentId || null
    })
  });

  if (!rpcRes.ok) {
    return jsonResponse(
      { error: 'Failed to fulfill billing order in database.' },
      502
    );
  }

  const fulfillment = await rpcRes.json().catch(() => ({ ok: true }));
  return jsonResponse({
    ok: true,
    event: eventType,
    fulfillment
  });
}

export async function onRequestPost(context) {
  return handleBillingWebhookRequest(context.request, context.env || {});
}
