/**
 * Naming a journal from a credential.
 *
 * Every request carries either a session token (a signed-in Google account) or
 * a capability key. This module turns whichever is present into the journal it
 * names — creating it on first contact where that is safe — and is the only
 * place a journal id is ever derived. No handler takes a journal id from a
 * request body, which is what keeps the scoping audit small.
 */

import { bearerToken, hashKey, looksLikeKey, timingSafeEqual } from './auth';
import { randomToken, SESSION_TTL_MS } from './oauth';
import type { Env } from './env';

/**
 * The signed-in reader, or null.
 *
 * The bearer token is looked up by its hash; the row is only trusted while it
 * has not expired. Sessions slide: a reader who keeps using the app is never
 * asked to sign in again, and the extension happens on read rather than via a
 * refresh-token dance, which a single-page app has no way to keep quiet about.
 */
export async function resolveUser(request: Request, env: Env): Promise<{ id: string; email?: string; name?: string; picture?: string } | null> {
  const token = bearerToken(request);
  if (!token) return null;
  const hash = await hashKey(token);
  const now = Date.now();
  const row = await env.DB.prepare(
    `SELECT s.expires_at, u.id, u.email, u.name, u.picture
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?`,
  )
    .bind(hash)
    .first<{ expires_at: number; id: string; email: string | null; name: string | null; picture: string | null }>();
  if (!row || row.expires_at <= now) return null;

  // Slide the expiry when more than half the session has passed.
  if (row.expires_at - now < SESSION_TTL_MS / 2) {
    await env.DB.prepare('UPDATE sessions SET expires_at = ? WHERE token_hash = ?')
      .bind(now + SESSION_TTL_MS, hash)
      .run();
  }
  return { id: row.id, email: row.email ?? undefined, name: row.name ?? undefined, picture: row.picture ?? undefined };
}

/** Resolves the journal named by the session token or the key, creating it on first contact. */
export async function resolveJournal(request: Request, env: Env, create: boolean): Promise<{ id: string; revision: number } | null> {
  // A signed-in reader reaches the account's journal, even when a key is also
  // present: the account is the identity, the key is the legacy path.
  const user = await resolveUser(request, env);
  if (user) return resolveJournalForUser(env, user, create);

  const key = request.headers.get('X-Journal-Key');
  if (!looksLikeKey(key)) return null;
  const hash = await hashKey(key, env.JOURNAL_PEPPER);
  const now = Date.now();

  const existing = await env.DB.prepare('SELECT id, revision, key_hash FROM journals WHERE key_hash = ?')
    .bind(hash)
    .first<{ id: string; revision: number; key_hash: string }>();

  if (existing) {
    if (!timingSafeEqual(existing.key_hash, hash)) return null;
    // Cheap liveness stamp; also gives the GC a way to spot abandoned journals.
    await env.DB.prepare('UPDATE journals SET last_seen_at = ? WHERE id = ?').bind(now, existing.id).run();
    return { id: existing.id, revision: existing.revision };
  }

  if (!create) return null;

  // The journal id is opaque and derived from the key hash, so the same key
  // always names the same journal even across a race between two devices.
  const id = `j_${hash.slice(0, 24)}`;
  await env.DB.prepare(
    `INSERT INTO journals (id, key_hash, schema_version, revision, created_at, last_seen_at)
     VALUES (?, ?, 3, 0, ?, ?)
     ON CONFLICT(key_hash) DO NOTHING`,
  )
    .bind(id, hash, now, now)
    .run();

  const created = await env.DB.prepare('SELECT id, revision FROM journals WHERE key_hash = ?')
    .bind(hash)
    .first<{ id: string; revision: number }>();
  return created ? { id: created.id, revision: created.revision } : null;
}

/**
 * The journal a signed-in reader owns, creating it on first contact.
 *
 * `key_hash` is NOT NULL in the schema, so an account journal carries a random
 * placeholder credential that is never given out: the account's session is the
 * only way in. The insert races are benign — a concurrent first sign-in either
 * conflicts on the unique owner index or lands after the read, and both end at
 * the same journal.
 */
export async function resolveJournalForUser(
  env: Env,
  user: { id: string; email?: string; name?: string; picture?: string },
  create: boolean,
): Promise<{ id: string; revision: number } | null> {
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO users (id, email, name, picture, created_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET email = excluded.email, name = excluded.name,
       picture = excluded.picture, last_seen_at = excluded.last_seen_at`,
  )
    .bind(user.id, user.email ?? null, user.name ?? null, user.picture ?? null, now, now)
    .run();

  const existing = await env.DB.prepare('SELECT id, revision FROM journals WHERE user_id = ?')
    .bind(user.id)
    .first<{ id: string; revision: number }>();
  if (existing) {
    await env.DB.prepare('UPDATE journals SET last_seen_at = ? WHERE id = ?').bind(now, existing.id).run();
    return existing;
  }
  if (!create) return null;

  const credentialHash = await hashKey(randomToken());
  const id = `j_u_${credentialHash.slice(0, 24)}`;
  try {
    await env.DB.prepare(
      `INSERT INTO journals (id, key_hash, schema_version, revision, created_at, last_seen_at, user_id)
       VALUES (?, ?, 3, 0, ?, ?, ?)`,
    )
      .bind(id, credentialHash, now, now, user.id)
      .run();
  } catch {
    // Lost a create race against the unique owner index; the read decides.
  }
  return await env.DB.prepare('SELECT id, revision FROM journals WHERE user_id = ?')
    .bind(user.id)
    .first<{ id: string; revision: number }>();
}
