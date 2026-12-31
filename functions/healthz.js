/**
 * GET /healthz — Lightweight Cloudflare Pages Functions health endpoint (zero secrets exposed).
 */

import { jsonResponse } from './_shared.js';

export async function onRequestGet(context) {
  const env = context.env || {};
  return jsonResponse({
    ok: true,
    status: 'ok',
    service: 'icse-podha-portal',
    runtime: 'cloudflare-pages',
    timestamp: new Date().toISOString(),
    config: {
      telegramBotConfigured: Boolean(String(env.TELEGRAM_BOT_TOKEN || '').trim()),
      youtubeApiConfigured: Boolean(String(env.YOUTUBE_API_KEY || '').trim())
    }
  });
}
