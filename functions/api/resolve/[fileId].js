/**
 * GET /api/resolve/:fileId — Same-origin protected PDF metadata resolver.
 * Never leaks Telegram file_path, bot tokens, or raw api.telegram.org URLs.
 */

import {
  isSameOriginMediaRequestAllowed,
  isValidFileId,
  jsonResponse,
  lookupLargeFallbackMirror,
  resolveSafeTelegramChannelUrl,
  resolveTelegramFileMeta,
  sanitizeErrorMessage
} from '../../_shared.js';

export async function onRequestGet(context) {
  const { request, params, env = {} } = context;

  if (!isSameOriginMediaRequestAllowed(request, env)) {
    return jsonResponse(
      { ok: false, error: 'CROSS_ORIGIN_BLOCKED', message: 'Cross-origin access to document resolver is not permitted.' },
      403,
      { 'Cross-Origin-Resource-Policy': 'same-origin' }
    );
  }

  let fileId = '';
  try {
    fileId = decodeURIComponent(String((params && params.fileId) || '')).trim();
  } catch {
    fileId = '';
  }

  if (!isValidFileId(fileId)) {
    return jsonResponse(
      { ok: false, error: 'INVALID_FILE_ID', message: 'Missing or invalid fileId parameter.' },
      400,
      { 'Cross-Origin-Resource-Policy': 'same-origin' }
    );
  }

  // Check if catalog specifies a 24/7 Internet Archive mirror for large (>20MB) files
  const mirror = await lookupLargeFallbackMirror(fileId, request, env);
  if (mirror && mirror.fallbackUrl) {
    return jsonResponse(
      { ok: true, isLargeFile: true, streamUrl: mirror.fallbackUrl },
      200,
      { 'Cross-Origin-Resource-Policy': 'same-origin' }
    );
  }

  const botToken = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!botToken) {
    return jsonResponse(
      { ok: false, error: 'SERVICE_UNAVAILABLE', message: 'Document storage service is not configured.' },
      503,
      { 'Cross-Origin-Resource-Policy': 'same-origin' }
    );
  }

  try {
    const meta = await resolveTelegramFileMeta(fileId, botToken);
    return jsonResponse(
      {
        ok: true,
        fileId,
        fileSize: meta.fileSize,
        streamUrl: `/api/stream/${encodeURIComponent(fileId)}`
      },
      200,
      { 'Cross-Origin-Resource-Policy': 'same-origin' }
    );
  } catch (err) {
    console.error('[Pages/Resolve] Error:', sanitizeErrorMessage(err && err.message));
    if (err && err.code === 'FILE_TOO_LARGE') {
      return jsonResponse(
        {
          ok: false,
          error: 'FILE_TOO_LARGE',
          message: 'File exceeds 20MB Telegram Bot API limit. Open directly in Telegram.',
          fileId,
          fileSize: err.fileSize || null,
          telegramLink: resolveSafeTelegramChannelUrl(env)
        },
        413,
        { 'Cross-Origin-Resource-Policy': 'same-origin' }
      );
    }
    return jsonResponse(
      { ok: false, error: 'RESOLVE_FAILED', message: 'Failed to resolve document metadata.', fileId },
      502,
      { 'Cross-Origin-Resource-Policy': 'same-origin' }
    );
  }
}
