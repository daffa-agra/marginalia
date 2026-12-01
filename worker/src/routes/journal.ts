/**
 * The journal endpoints: the registrar and the sync.
 *
 * `/api/hello` registers a journal on first contact; `/api/sync` is the whole
 * data plane — push what you owe, pull what you missed, one transaction. A
 * REST surface per entity would mean twelve endpoints that each need their own
 * auth, validation and scoping, and twelve chances to forget the `journal_id`
 * filter. One sync endpoint can be made correct once.
 */

import { json, unauthorised } from '../auth';
import { corsHeaders } from '../env';
import type { Env } from '../env';
import { badRequest, isRecord } from '../http';
import { resolveJournal } from '../resolver';
import { mergeCollection, toRow } from '../sync';
import type { Syncable } from '../sync';

const MAX_SYNC_BODY = 2 * 1024 * 1024;

/** Coerces an untrusted collection into sync records, dropping malformed ones. */
function pickRecords(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item) => {
    if (!isRecord(item)) return false;
    if (typeof item.id !== 'string' || item.id.length === 0 || item.id.length > 200) return false;
    if (typeof item.updatedAt !== 'number' || !Number.isFinite(item.updatedAt)) return false;
    return true;
  });
}

export async function handleHello(request: Request, env: Env): Promise<Response> {
  const journal = await resolveJournal(request, env, true);
  // CORS must ride on every JSON response, not only /api/sync's: a browser
  // that cannot read the response treats the request as failed, so /api/hello
  // without the header made registration "offline" from the app's point of view.
  if (!journal) return unauthorised(corsHeaders(request, env));
  return json({ journalId: journal.id, revision: journal.revision }, 200, corsHeaders(request, env));
}

export async function handleSync(request: Request, env: Env, cors: Record<string, string>): Promise<Response> {
  // Reject on the declared length before reading the body: reading it first and
  // then checking would let a client make the Worker buffer megabytes it is about
  // to refuse, which is exactly the CPU/memory budget this endpoint must respect.
  const declared = Number(request.headers.get('Content-Length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_SYNC_BODY) {
    return badRequest(`Sync body is limited to ${Math.round(MAX_SYNC_BODY / 1024)} kB`, request, env);
  }

  const journal = await resolveJournal(request, env, false);
  if (!journal) return unauthorised(corsHeaders(request, env));

  const text = await request.text();
  if (text.length > MAX_SYNC_BODY) {
    return badRequest(`Sync body is limited to ${Math.round(MAX_SYNC_BODY / 1024)} kB`, request, env);
  }

  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return badRequest('Body is not valid JSON', request, env);
  }
  if (!isRecord(body)) return badRequest('Body must be an object', request, env);

  const since = typeof body.since === 'number' && Number.isFinite(body.since) ? body.since : 0;
  const changes = isRecord(body.changes) ? body.changes : {};
  const incoming = {
    books: pickRecords(changes.books),
    quotes: pickRecords(changes.quotes),
    shelves: pickRecords(changes.shelves),
    positions: pickRecords(changes.positions),
  };

  const conflicts: Array<{ kind: string; id: string }> = [];

  // Read the stored rows the client might collide with, then decide.
  const stored = new Map<string, Syncable>();
  const statements: D1PreparedStatement[] = [];

  for (const kind of ['books', 'quotes', 'shelves', 'positions'] as const) {
    const records = incoming[kind];
    if (records.length === 0) continue;

    if (kind === 'positions') {
      const rows = await env.DB.prepare(
        'SELECT book_id, updated_at FROM positions WHERE journal_id = ?',
      )
        .bind(journal.id)
        .all<{ book_id: string; updated_at: number }>();
      for (const row of rows.results ?? []) {
        stored.set(`${kind}:${row.book_id}`, { id: row.book_id, updatedAt: row.updated_at });
      }
    } else {
      const table = kind;
      const rows = await env.DB.prepare(
        `SELECT id, updated_at, deleted_at FROM ${table} WHERE journal_id = ?`,
      )
        .bind(journal.id)
        .all<{ id: string; updated_at: number; deleted_at: number | null }>();
      for (const row of rows.results ?? []) {
        stored.set(`${kind}:${row.id}`, {
          id: row.id,
          updatedAt: row.updated_at,
          deletedAt: row.deleted_at ?? undefined,
        });
      }
    }

    const current = new Map<string, Syncable>();
    for (const record of records) {
      const key = `${kind}:${record.id}`;
      const existing = stored.get(key);
      if (existing) current.set(String(record.id), existing);
    }

    const outcome = mergeCollection(
      kind,
      current,
      records.map((r) => ({ ...r, id: String(r.id), updatedAt: Number(r.updatedAt) })),
    );
    conflicts.push(...outcome.conflicts);
    for (const record of outcome.writes) {
      const { sql, params } = toRow(kind, journal.id, record);
      statements.push(env.DB.prepare(sql).bind(...params));
    }
  }

  //
  // The batch below is one transaction: revision bump, the upserts (each stamping
  // itself with that same new revision as its `seq`), and the read-back. Running
  // the read-back inside the transaction is what makes `since` sound — rows a
  // concurrent sync writes afterwards carry a higher seq and arrive next time.
  const bump = env.DB.prepare(
    'UPDATE journals SET revision = revision + 1 WHERE id = ? RETURNING revision',
  ).bind(journal.id);

  // Everything changed since the client's last revision, tombstones included.
  //
  // The filter is on `seq`, not `updated_at`: a record's timestamp is whatever a
  // client's clock said, while `since` is this journal's revision counter.
  // Comparing the two is what re-echoed every quote on every sync.
  const readBack = [
    env.DB.prepare(
      'SELECT data, deleted_at FROM books WHERE journal_id = ? AND seq > ?',
    ).bind(journal.id, since),
    env.DB.prepare(
      'SELECT data, deleted_at FROM quotes WHERE journal_id = ? AND seq > ?',
    ).bind(journal.id, since),
    env.DB.prepare(
      'SELECT id, name, sort_order, created_at, updated_at, deleted_at FROM shelves WHERE journal_id = ? AND seq > ?',
    ).bind(journal.id, since),
    env.DB.prepare(
      'SELECT book_id, chapter, fraction, updated_at FROM positions WHERE journal_id = ? AND seq > ?',
    ).bind(journal.id, since),
  ];

  const batched = await env.DB.batch([...statements, bump, ...readBack]);

  const bumped = batched[statements.length] as D1Result<{ revision: number }> | undefined;
  const revision = bumped?.results?.[0]?.revision ?? journal.revision + 1;
  const [outBooks, outQuotes, outShelves, outPositions] = batched.slice(statements.length + 1) as [
    D1Result<{ data: string; deleted_at: number | null }>,
    D1Result<{ data: string; deleted_at: number | null }>,
    D1Result<Record<string, unknown>>,
    D1Result<Record<string, unknown>>,
  ];

  return json(
    {
      // Echoed so the client can notice the journal itself changed — a sign-in
      // moving this device from its key journal to its account journal — and
      // reset the counters it filters push and pull with.
      journalId: journal.id,
      revision,
      changes: {
        books: (outBooks.results ?? []).map((r) => ({
          ...JSON.parse(r.data),
          ...(r.deleted_at ? { deletedAt: r.deleted_at } : {}),
        })),
        quotes: (outQuotes.results ?? []).map((r) => ({
          ...JSON.parse(r.data),
          ...(r.deleted_at ? { deletedAt: r.deleted_at } : {}),
        })),
        shelves: (outShelves.results ?? []).map((r: Record<string, unknown>) => ({
          id: r.id,
          name: r.name,
          sortOrder: r.sort_order,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
          deletedAt: r.deleted_at ?? undefined,
        })),
        positions: (outPositions.results ?? []).map((r: Record<string, unknown>) => ({
          id: r.book_id,
          chapter: r.chapter,
          fraction: r.fraction,
          updatedAt: r.updated_at,
        })),
      },
      conflicts,
    },
    200,
    cors,
  );
}
