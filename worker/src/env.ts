/**
 * The Worker's bindings and the origins it talks to.
 *
 * `Env` is the whole surface between Cloudflare and this code: the D1 journal,
 * the R2 bucket, the sign-in secrets, and the allow-list that decides which
 * browser origins may call the API and complete a sign-in. Handlers import the
 * type from here so the router stays a router.
 */

export interface Env {
  DB: D1Database;
  BOOKS: R2Bucket;
  /** Optional pepper; without it the hash is a plain SHA-256 of the key. */
  JOURNAL_PEPPER?: string;
  R2_ACCOUNT_ID: string;
  R2_ACCESS_KEY_ID: string;
  R2_SECRET_ACCESS_KEY: string;
  R2_BUCKET: string;
  /** Google sign-in. Without these, /api/auth/* answers 503 and the app stays on the key. */
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Allowed browser origins, comma separated. */
  ALLOWED_ORIGINS?: string;
}


const DEFAULT_ORIGINS = [
  'https://books.daffagra.my.id',
  'http://127.0.0.1:4173',
  'http://localhost:4173',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

export function corsHeaders(request: Request, env: Env): Record<string, string> {
  const origin = request.headers.get('Origin') ?? '';
  const permitted = allowedOrigins(env).includes(origin) ? origin : allowedOrigins(env)[0];
  return {
    'Access-Control-Allow-Origin': permitted,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, X-Journal-Key, Authorization',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

/** The origins allowed to talk to this API — also the only sign-in redirect targets. */
export function allowedOrigins(env: Env): string[] {
  return env.ALLOWED_ORIGINS
    ? env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
    : DEFAULT_ORIGINS;
}

