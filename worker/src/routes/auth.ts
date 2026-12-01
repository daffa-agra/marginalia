/**
 * Google sign-in.
 *
 * Two JSON posts and a redirect: `/api/auth/start` mints the state, PKCE
 * verifier and nonce into D1 and returns the consent-screen URL; Google sends
 * the reader back to the app's own origin root; `/api/auth/callback` swaps the
 * code for an id_token (the client secret never leaves the Worker), checks it,
 * and issues the opaque session token. Whoami and logout round the session off.
 */

import { bearerToken, hashKey, json, unauthorised } from '../auth';
import { allowedOrigins, corsHeaders } from '../env';
import type { Env } from '../env';
import { badRequest, isRecord } from '../http';
import {
  buildAuthorizeUrl,
  decodeIdToken,
  isAllowedRedirect,
  OAUTH_STATE_TTL_MS,
  pkceChallenge,
  profileOf,
  randomToken,
  SESSION_TTL_MS,
  validateClaims,
} from '../oauth';
import { resolveUser } from '../resolver';

function authConfigured(env: Env): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET);
}

function authNotConfigured(request: Request, env: Env): Response {
  return json(
    { error: 'Sign-in is not configured on this server yet. The journal key still works.' },
    503,
    corsHeaders(request, env),
  );
}

export async function handleAuthStart(request: Request, env: Env): Promise<Response> {
  if (!authConfigured(env)) return authNotConfigured(request, env);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return badRequest('Body is not valid JSON', request, env);
  }
  if (!isRecord(body)) return badRequest('Body must be an object', request, env);

  const redirectUri = typeof body.redirectUri === 'string' ? body.redirectUri : '';
  // The app's own origin, and nothing else: Google returns the code there, so
  // an arbitrary redirect would hand an authorization code to a stranger.
  if (!isAllowedRedirect(redirectUri, allowedOrigins(env))) {
    return badRequest('This app may not complete sign-in from that address', request, env);
  }

  const state = randomToken(32);
  const codeVerifier = randomToken(32);
  const nonce = randomToken(16);
  const now = Date.now();

  // Stale attempts are dropped as a side effect rather than waiting for the
  // cron: this endpoint is the only one a stuck sign-in ever touches again.
  await env.DB.batch([
    env.DB.prepare(
      'INSERT INTO oauth_states (state, code_verifier, nonce, redirect_uri, created_at) VALUES (?, ?, ?, ?, ?)',
    ).bind(state, codeVerifier, nonce, redirectUri, now),
    env.DB.prepare('DELETE FROM oauth_states WHERE created_at < ?').bind(now - OAUTH_STATE_TTL_MS),
  ]);

  const authorizeUrl = buildAuthorizeUrl({
    clientId: env.GOOGLE_CLIENT_ID!,
    redirectUri,
    state,
    nonce,
    codeChallenge: await pkceChallenge(codeVerifier),
  });
  return json({ authorizeUrl }, 200, corsHeaders(request, env));
}

export async function handleAuthCallback(request: Request, env: Env): Promise<Response> {
  if (!authConfigured(env)) return authNotConfigured(request, env);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return badRequest('Body is not valid JSON', request, env);
  }
  if (!isRecord(body)) return badRequest('Body must be an object', request, env);

  const code = typeof body.code === 'string' ? body.code : '';
  const state = typeof body.state === 'string' ? body.state : '';
  const redirectUri = typeof body.redirectUri === 'string' ? body.redirectUri : '';
  if (!code || !state || !redirectUri) {
    return badRequest('code, state and redirectUri are required', request, env);
  }

  const row = await env.DB.prepare(
    'SELECT code_verifier, nonce, redirect_uri, created_at FROM oauth_states WHERE state = ?',
  )
    .bind(state)
    .first<{ code_verifier: string; nonce: string; redirect_uri: string; created_at: number }>();
  // Unknown, already used, or expired: all get the same answer, and none get
  // a hint about which. A state is consumed exactly once.
  if (!row || Date.now() - row.created_at > OAUTH_STATE_TTL_MS || row.redirect_uri !== redirectUri) {
    return json({ error: 'This sign-in attempt is unknown or has expired. Start again.' }, 400, corsHeaders(request, env));
  }
  await env.DB.prepare('DELETE FROM oauth_states WHERE state = ?').bind(state).run();

  let tokenResponse: Response;
  try {
    tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: env.GOOGLE_CLIENT_ID!,
        client_secret: env.GOOGLE_CLIENT_SECRET!,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code_verifier: row.code_verifier,
      }),
    });
  } catch {
    return json({ error: 'Google did not answer. Try signing in again.' }, 504, corsHeaders(request, env));
  }
  if (!tokenResponse.ok) {
    return json({ error: 'Google refused this sign-in. Start again.' }, 502, corsHeaders(request, env));
  }

  const tokens = (await tokenResponse.json().catch(() => null)) as { id_token?: string } | null;
  if (!tokens || typeof tokens.id_token !== 'string') {
    return json({ error: 'Google did not return an identity. Start again.' }, 502, corsHeaders(request, env));
  }
  const claims = decodeIdToken(tokens.id_token);
  if (!claims || !validateClaims(claims, { clientId: env.GOOGLE_CLIENT_ID!, nonce: row.nonce, now: Date.now() })) {
    return json({ error: 'The identity Google returned could not be trusted. Start again.' }, 401, corsHeaders(request, env));
  }

  const user = profileOf(claims);
  const token = randomToken();
  const tokenHash = await hashKey(token);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, email, name, picture, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET email = excluded.email, name = excluded.name,
         picture = excluded.picture, last_seen_at = excluded.last_seen_at`,
    ).bind(user.id, user.email ?? null, user.name ?? null, user.picture ?? null, now, now),
    env.DB.prepare(
      'INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)',
    ).bind(tokenHash, user.id, now, now + SESSION_TTL_MS),
  ]);

  return json({ token, expiresAt: now + SESSION_TTL_MS, user }, 200, corsHeaders(request, env));
}

export async function handleAuthSession(request: Request, env: Env): Promise<Response> {
  const user = await resolveUser(request, env);
  if (!user) return unauthorised(corsHeaders(request, env), 'Not signed in');
  return json({ user }, 200, corsHeaders(request, env));
}

export async function handleAuthLogout(request: Request, env: Env): Promise<Response> {
  const token = bearerToken(request);
  if (token) {
    await env.DB.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await hashKey(token)).run();
  }
  // Signing out is idempotent: an unknown or already-dead token still ends up
  // in the same place, so the client can always clear its local copy after this.
  return json({ ok: true }, 200, corsHeaders(request, env));
}
