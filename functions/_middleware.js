/**
 * Cloudflare Pages Functions Middleware
 * Applies security headers and scoped same-origin CORS across all /api/* and /healthz responses.
 */

import {
  getSameOriginCorsOrigin,
  isSameOriginMediaRequestAllowed,
  isSecureRequest,
  jsonResponse
} from './_shared.js';

const PORTAL_CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://cdn.tailwindcss.com https://cdnjs.cloudflare.com https://cdn.jsdelivr.net https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' https://fonts.gstatic.com data:",
  "img-src 'self' data: blob: https://i.ytimg.com https://lh3.googleusercontent.com https://*.googleusercontent.com",
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://cdnjs.cloudflare.com https://cloudflareinsights.com",
  "worker-src 'self' blob: https://cdnjs.cloudflare.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "object-src 'none'"
].join('; ');

function applySecurityAndCorsHeaders(headers, request, env) {
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('X-Frame-Options', 'DENY');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  headers.set('X-DNS-Prefetch-Control', 'off');
  headers.set('Cross-Origin-Opener-Policy', 'same-origin');
  headers.set('Content-Security-Policy', PORTAL_CSP);

  if (isSecureRequest(request)) {
    headers.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  const allowedOrigin = getSameOriginCorsOrigin(request, env);
  if (allowedOrigin) {
    headers.set('Access-Control-Allow-Origin', allowedOrigin);
    headers.set('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Origin, Range, Content-Type, Accept, Authorization');
    headers.set('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges');
    headers.set('Vary', 'Origin');
  }
}

export async function onRequest(context) {
  const { request, env } = context;
  const pathname = new URL(request.url).pathname;

  if (request.method === 'OPTIONS') {
    if (
      (pathname.startsWith('/api/stream') || pathname.startsWith('/api/resolve')) &&
      !isSameOriginMediaRequestAllowed(request, env)
    ) {
      const blocked = jsonResponse(
        { error: 'CROSS_ORIGIN_BLOCKED', message: 'Cross-origin access is not permitted.' },
        403,
        { 'Cross-Origin-Resource-Policy': 'same-origin' }
      );
      applySecurityAndCorsHeaders(blocked.headers, request, env);
      return blocked;
    }

    const preflightHeaders = new Headers();
    applySecurityAndCorsHeaders(preflightHeaders, request, env);
    return new Response(null, { status: 204, headers: preflightHeaders });
  }

  const response = await context.next();
  const wrapped = new Response(response.body, response);
  applySecurityAndCorsHeaders(wrapped.headers, request, env);
  return wrapped;
}
