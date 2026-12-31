/**
 * GET /api/config — Public non-secret client configuration.
 */

import {
  getRequestOrigin,
  jsonResponse,
  resolveSafeSupabaseConfig,
  resolveSafeTelegramChannelUrl
} from '../_shared.js';

export async function onRequestGet(context) {
  const env = context.env || {};
  const supabaseConfig = resolveSafeSupabaseConfig(env);
  return jsonResponse({
    baseUrl: getRequestOrigin(context.request),
    telegramChannelLink: resolveSafeTelegramChannelUrl(env),
    ...supabaseConfig
  });
}
