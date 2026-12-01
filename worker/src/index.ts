/**
 * The API router — deliberately thin.
 *
 * Eight endpoints, one per line in the switch below: a registrar, one sync,
 * two file-signing endpoints, four for sign-in. Everything each of them does
 * lives in `routes/`, the credentials they share in `auth.ts` and `resolver.ts`,
 * and the bindings in `env.ts`. A REST surface per entity would mean twelve
 * endpoints that each need their own auth, validation and scoping; one sync
 * endpoint can be made correct once.
 *
 * Everything is scoped by the journal resolved from the session token or the
 * capability key. No endpoint accepts a journal id from the request body.
 */

import { json } from './auth';
import { corsHeaders } from './env';
import type { Env } from './env';
import { collectGarbage, collectSessions } from './gc';
import { handleHello, handleSync } from './routes/journal';
import { handleUploadUrl, handleReadUrl, r2Config } from './routes/files';
import {
  handleAuthCallback,
  handleAuthLogout,
  handleAuthSession,
  handleAuthStart,
} from './routes/auth';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const cors = corsHeaders(request, env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }
    if (request.method !== 'POST' && !(request.method === 'GET' && url.pathname === '/api/auth/session')) {
      return json({ error: 'Method not allowed' }, 405, cors);
    }

    try {
      switch (url.pathname) {
        case '/api/hello':
          return await handleHello(request, env);
        case '/api/sync':
          await env.BOOKS.head('__warm__').catch(() => null); // touch the binding early
          return await handleSync(request, env, cors);
        case '/api/files/upload-url':
          return await handleUploadUrl(request, env);
        case '/api/files/read-url':
          return await handleReadUrl(request, env);
        case '/api/auth/start':
          return await handleAuthStart(request, env);
        case '/api/auth/callback':
          return await handleAuthCallback(request, env);
        case '/api/auth/session':
          return await handleAuthSession(request, env);
        case '/api/auth/logout':
          return await handleAuthLogout(request, env);
        default:
          return json({ error: 'Not found' }, 404, cors);
      }
    } catch (err) {
      // Never leak an exception message: it can name tables and internals.
      console.error('request failed', err instanceof Error ? err.stack : err);
      return json({ error: 'Something went wrong' }, 500, cors);
    }
  },

  /**
   * The nightly collection: expired sessions and abandoned sign-ins, then the
   * object pass. The cron runs without R2 credentials as a no-op when storage
   * is not configured, so it only earns its keep once the bucket is bound.
   */
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(collectSessions(env.DB));
    const config = r2Config(env);
    if (!config) return;
    ctx.waitUntil(collectGarbage(env.DB, config));
  },
};
