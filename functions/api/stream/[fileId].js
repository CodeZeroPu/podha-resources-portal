/**
 * GET & HEAD /api/stream/:fileId — Same-origin protected Telegram PDF streaming proxy.
 * Supports full HTTP Range (206 Partial Content) chunk streaming for large PDFs (20–50 MiB+)
 * without buffering bodies in memory and without leaking TELEGRAM_BOT_TOKEN or raw api.telegram.org URLs.
 */

import {
  isSameOriginMediaRequestAllowed,
  isValidFileId,
  jsonResponse,
  resolveSafeTelegramChannelUrl,
  resolveTelegramFileMeta,
  sanitizeErrorMessage
} from '../../_shared.js';

async function handleStreamRequest(context) {
  const { request, params, env = {} } = context;
  const isHead = request.method === 'HEAD';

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

  const botToken = String(env.TELEGRAM_BOT_TOKEN || env.BOT_TOKEN || '').trim();
  if (!botToken) {
    return jsonResponse(
      { error: 'SERVICE_UNAVAILABLE', message: 'Document streaming service is not configured.' },
      503,
      { 'Cross-Origin-Resource-Policy': 'same-origin' }
    );
  }

  try {
    const meta = await resolveTelegramFileMeta(fileId, botToken);
    const telegramFileUrl = `https://api.telegram.org/file/bot${encodeURIComponent(botToken)}/${meta.filePath}`;
    const rangeHeader = request.headers.get('range');

    const responseHeaders = new Headers({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'inline; filename="study-document.pdf"',
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, max-age=1800, no-transform',
      'Cross-Origin-Resource-Policy': 'same-origin'
    });

    if (isHead) {
      const headHeaders = {};
      if (rangeHeader) headHeaders['Range'] = rangeHeader;
      const headRes = await fetch(telegramFileUrl, {
        method: 'HEAD',
        headers: headHeaders,
        redirect: 'follow'
      });

      if (headRes.ok || headRes.status === 206) {
        const cr = headRes.headers.get('content-range');
        if (cr) responseHeaders.set('Content-Range', cr);
        const cl = headRes.headers.get('content-length');
        if (cl) {
          responseHeaders.set('Content-Length', cl);
        } else if (typeof meta.fileSize === 'number' && meta.fileSize > 0) {
          responseHeaders.set('Content-Length', String(meta.fileSize));
        }
        return new Response(null, { status: headRes.status, headers: responseHeaders });
      }

      if (typeof meta.fileSize === 'number' && meta.fileSize > 0) {
        responseHeaders.set('Content-Length', String(meta.fileSize));
        return new Response(null, { status: 200, headers: responseHeaders });
      }

      return jsonResponse(
        { error: 'STREAM_UNAVAILABLE', message: 'Unable to inspect document headers from upstream storage.', fileId },
        502,
        { 'Cross-Origin-Resource-Policy': 'same-origin' }
      );
    }

    const upstreamHeaders = {};
    if (rangeHeader) {
      upstreamHeaders['Range'] = rangeHeader;
    }

    const upstreamRes = await fetch(telegramFileUrl, {
      method: 'GET',
      headers: upstreamHeaders,
      redirect: 'follow'
    });

    if (upstreamRes.status === 416) {
      const cr416 = upstreamRes.headers.get('content-range');
      if (cr416) responseHeaders.set('Content-Range', cr416);
      return new Response(null, { status: 416, headers: responseHeaders });
    }

    if (!upstreamRes.ok && upstreamRes.status !== 206) {
      console.error('[Pages/Stream] Upstream HTTP error:', upstreamRes.status);
      return jsonResponse(
        { error: 'STREAM_UNAVAILABLE', message: 'Unable to stream document from upstream storage.', fileId },
        502,
        { 'Cross-Origin-Resource-Policy': 'same-origin' }
      );
    }

    const contentRange = upstreamRes.headers.get('content-range');
    if (contentRange) responseHeaders.set('Content-Range', contentRange);

    const contentLength = upstreamRes.headers.get('content-length');
    if (contentLength) {
      responseHeaders.set('Content-Length', contentLength);
    } else if (upstreamRes.status === 200 && typeof meta.fileSize === 'number' && meta.fileSize > 0) {
      responseHeaders.set('Content-Length', String(meta.fileSize));
    }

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
          message: 'File exceeds Telegram Bot API transfer limit. Open directly in Telegram for full access.',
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

export async function onRequestGet(context) {
  return handleStreamRequest(context);
}

export async function onRequestHead(context) {
  return handleStreamRequest(context);
}
