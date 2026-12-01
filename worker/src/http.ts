/**
 * Small shared pieces every handler needs: a request-body guard and the one
 * 400 that every endpoint phrases the same way.
 *
 * Responses go through `json()` in `auth.ts`, which also carries the CORS
 * headers and the no-store cache rule; nothing in here builds a body itself.
 */

import { corsHeaders } from './env';
import type { Env } from './env';
import { json } from './auth';

export function badRequest(error: string, request: Request, env: Env): Response {
  // Errors carry CORS too: a browser that cannot read the body reports a
  // generic network failure, and the reader deserves the real reason.
  return json({ error }, 400, corsHeaders(request, env));
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
