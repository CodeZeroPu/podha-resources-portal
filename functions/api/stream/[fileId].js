/**
 * GET /api/stream/:fileId — Same-origin protected Telegram PDF streaming proxy.
 * Streams PDF bytes directly with Range support; never leaks TELEGRAM_BOT_TOKEN or raw api.telegram.org URLs.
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
      { error: 'CROSS_ORIGIN_BLOCKED', message: 'Cross-origin hotlinking to PDF streams is not permitted.' },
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
      { error: 'INVALID_FILE_ID', message: 'Missing or invalid fileId parameter.' },
      400,
      { 'Cross-Origin-Resource-Policy': 'same-origin' }
    );
  }

  // Redirect directly if catalog defines a safe Internet Archive large-file mirror
  const mirror = await lookupLargeFallbackMirror(fileId, request, env);
  if (mirror && mirror.fallbackUrl) {
    return new Response(null, {
      status: 302,
      headers: {
        'Location': mirror.fallbackUrl,
        'Cache-Control': 'no-store',
        'Cross-Origin-Resource-Policy': 'same-origin'
      }
    });
  }

  const botToken = String(env.TELEGRAM_BOT_TOKEN || '').trim();
  if (!botToken) {
    return jsonResponse(
      { error: 'SERVICE_UNAVAILABLE', message: 'Document streaming service is not configured.' },
      503,
      { 'Cross-Origin-Resource-Policy': 'same-origin' }
    );
  }

  try {
    const meta = await resolveTelegramFileMeta(fileId, botToken);
    const upstreamHeaders = {};
    const rangeHeader = request.headers.get('range');
    if (rangeHeader) {
      upstreamHeaders['Range'] = rangeHeader;
    }

    const telegramFileUrl = `https://api.telegram.org/file/bot${encodeURIComponent(botToken)}/${meta.filePath}`;
    const upstreamRes = await fetch(telegramFileUrl, {
      method: 'GET',
      headers: upstreamHeaders,
      redirect: 'follow'
    });

    if (!upstreamRes.ok && upstreamRes.status !== 206) {
      console.error('[Pages/Stream] Upstream HTTP error:', upstreamRes.status);
      return jsonResponse(
        { error: 'STREAM_UNAVAILABLE', message: 'Unable to stream document from upstream storage.', fileId },
        502,
        { 'Cross-Origin-Resource-Policy': 'same-origin' }
      );
    }

    const responseHeaders = new Headers({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'inline; filename="study-document.pdf"',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=1800',
      'Cross-Origin-Resource-Policy': 'same-origin'
    });

    const contentRange = upstreamRes.headers.get('content-range');
    if (contentRange) responseHeaders.set('Content-Range', contentRange);
    const contentLength = upstreamRes.headers.get('content-length');
    if (contentLength) responseHeaders.set('Content-Length', contentLength);

    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      headers: responseHeaders
    });
  } catch (err) {
    console.error('[Pages/Stream] Stream failure:', sanitizeErrorMessage(err && err.message));
    if (err && err.code === 'FILE_TOO_LARGE') {
      return jsonResponse(
        {
          error: 'FILE_TOO_LARGE',
          message: 'File exceeds 20MB Telegram Bot API streaming limit. Open directly in Telegram for instant access (supports up to 2 GB).',
          fileId,
          fileSize: err.fileSize || null,
          telegramLink: resolveSafeTelegramChannelUrl(env)
        },
        413,
        { 'Cross-Origin-Resource-Policy': 'same-origin' }
      );
    }
    return jsonResponse(
      { error: 'STREAM_FAILED', message: 'Failed to resolve document stream.', fileId },
      502,
      { 'Cross-Origin-Resource-Policy': 'same-origin' }
    );
  }
}
