import type { FastifyInstance, FastifyRequest } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { GOOGLE_CALLBACK_PATH } from './googleRoutes.js';

export const COOKIE = 'mpcrm_session';

// Local-only protections:
//  - the server binds to 127.0.0.1 (config.ts);
//  - Host must be 127.0.0.1/localhost on our port, or the public address a proxy on this computer serves it at
//    (MPCRM_PUBLIC_URL, such as Tailscale Serve), which blocks DNS-rebinding from web pages;
//  - every /api request needs the access-token cookie, which is set by opening the launch URL once (or the Start
//    file's one-time code, core/launchCode.ts);
//  - state-changing requests must come from our own Origin.
// The one exception is EXTENSION_PATHS: the Firefox extension posts there with its own key (made in Settings)
// instead of the cookie, from its own origin. That key opens nothing else. And Google sends your browser back to
// GOOGLE_CALLBACK_PATH after signing in, maybe without the cookie: it only finishes a sign-in the CRM started, by its
// one-time state (googleRoutes.ts).

/** Where the Unitrust extension sends what it reads off the calendar. */
export const EXTENSION_PATH = '/api/unitrust/events';
/** Where it sends the policies it reads off the Business Management Report. */
export const EXTENSION_POLICIES_PATH = '/api/unitrust/policies';
const EXTENSION_PATHS = new Set([EXTENSION_PATH, EXTENSION_POLICIES_PATH]);
export const EXTENSION_KEY_HEADER = 'x-mpcrm-extension-key';

export function registerSecurity(
  app: FastifyInstance,
  opts: { token: string; port: number; publicOrigin?: string | null; extensionKey?: () => string | null; takeLaunchCode?: (code: string) => boolean },
) {
  const localHosts = [`127.0.0.1:${opts.port}`, `localhost:${opts.port}`];
  const allowedOrigins = new Set(localHosts.map((h) => `http://${h}`));
  const publicHost = opts.publicOrigin ? new URL(opts.publicOrigin).host : null;
  const allowedHosts = new Set(publicHost ? [...localHosts, publicHost] : localHosts);
  if (opts.publicOrigin) allowedOrigins.add(opts.publicOrigin);
  // Over https the cookie is marked Secure, so the browser never sends it over plain http.
  const cookie = (host: string) =>
    `${COOKIE}=${opts.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000${host === publicHost && opts.publicOrigin?.startsWith('https:') ? '; Secure' : ''}`;

  app.addHook('onRequest', async (req, reply) => {
    const host = req.headers.host ?? '';
    if (!allowedHosts.has(host)) {
      return reply.code(421).type('text/plain').send('Unrecognized host');
    }

    // Launch URL: /?t=<token> sets the cookie and redirects to a clean URL.
    const url = new URL(req.url, `http://${host}`);
    const t = url.searchParams.get('t');
    if (t !== null) {
      if (!safeEqual(t, opts.token)) return reply.code(403).type('text/plain').send('Invalid access link');
      reply.header('set-cookie', cookie(host));
      url.searchParams.delete('t');
      return reply.redirect(url.pathname + (url.search || ''), 303);
    }
    // The Start file's one-time code (core/launchCode.ts): works once, for a couple of minutes, then the same cookie.
    const c = url.searchParams.get('c');
    if (c !== null && req.method === 'GET') {
      if (!opts.takeLaunchCode?.(c)) {
        return reply.code(403).type('text/plain; charset=utf-8').send('This link has already been used or has run out. Open the CRM again with its Start file.');
      }
      reply.header('set-cookie', cookie(host));
      url.searchParams.delete('c');
      return reply.redirect(url.pathname + (url.search || ''), 303);
    }

    if (EXTENSION_PATHS.has(url.pathname) && req.method === 'POST') {
      const key = opts.extensionKey?.() ?? null;
      const given = req.headers[EXTENSION_KEY_HEADER];
      if (!key || typeof given !== 'string' || !safeEqual(given, key)) {
        return reply.code(401).send({ error: 'Wrong or missing extension key. Copy it again from the CRM: Settings → Unitrust extension.' });
      }
      return;
    }

    if (url.pathname === GOOGLE_CALLBACK_PATH && req.method === 'GET') return;

    if (req.url.startsWith('/api/')) {
      if (!safeEqual(readCookie(req) ?? '', opts.token)) {
        return reply.code(401).send({ error: 'Open the app using the link printed when it started.' });
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const origin = req.headers.origin;
        if (!origin || !allowedOrigins.has(origin)) {
          return reply.code(403).send({ error: 'Cross-origin request blocked' });
        }
      }
    }
  });

  app.addHook('onSend', async (_req, reply, payload) => {
    reply.header('x-content-type-options', 'nosniff');
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    reply.header('cache-control', 'no-store');
    // Calling from the computer: Twilio's calling library talks to Twilio (wss/https *.twilio.com) and plays its ring
    // and hang-up sounds from sdk.twilio.com. The call's audio itself is WebRTC, which this policy doesn't cover.
    // Writing out voicemails downloads the Whisper model from Hugging Face (huggingface.co, which sends the files from
    // *.hf.co), once; its runtime files come with the app.
    reply.header(
      'content-security-policy',
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
        "connect-src 'self' https://*.twilio.com wss://*.twilio.com https://huggingface.co https://*.huggingface.co https://*.hf.co; media-src 'self' blob: https://sdk.twilio.com https://*.twil.io; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    return payload;
  });
}

function readCookie(req: FastifyRequest): string | null {
  const raw = req.headers.cookie;
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return v.join('=');
  }
  return null;
}

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
