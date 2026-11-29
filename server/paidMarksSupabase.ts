/**
 * Paid marks in Supabase — the permanent copy.
 *
 * Reads and writes go through the Supabase REST API with the
 * SERVICE_ROLE key. That key lives ONLY in the server environment
 * (SUPABASE_SERVICE_ROLE_KEY in Vercel) — it is never in client code,
 * never in this repo, and never written to a log. It is the SAME key
 * already needed for topic replies and payments
 * (server/topicInbox.ts, server/paymentSupabase.ts): no new key is
 * needed for paid marks. The paid_marks table itself is created by
 * supabase/migrations/004_paid_marks.sql — run it once in the
 * Supabase dashboard SQL Editor. Until then the server answers with
 * storage 'json-only' and paid marks live only in data/catalog.json
 * (Express) or in memory (Cloudflare worker) — and on Vercel that
 * write vanishes on redeploy, which is exactly the bug Muktar hit:
 * a book marked paid showed paid, then was free again after refresh.
 *
 * This module is platform-neutral (no Node imports, only global
 * fetch) so both the Express server (server/app.ts) and the
 * Cloudflare worker (server/cf-api-handler.ts) use it. `fetchImpl`
 * is injectable so unit tests can pass a mock Supabase.
 */

import { getSupabaseAdminConfig, SupabaseAdminError, type SupabaseAdminConfig } from './topicInbox.js';

/** Plain-English note the admin panel carries next to the Paid
 *  toggle while Supabase is not set up yet. Shown to the admin
 *  only, never to buyers. */
export const PAID_MARKS_JSON_ONLY_NOTE =
  'Paid marks are saved for now only — set up Supabase to keep them permanently';

/** Plain-English note the admin panel carries once the permanent
 *  store is live. */
export const PAID_MARKS_SUPABASE_NOTE = 'Paid marks are saved permanently in Supabase.';

/** Where paid marks are kept. 'supabase' means the permanent
 *  table is configured; 'json-only' means the local catalog file
 *  (or worker memory) is all there is for now. */
export type PaidMarksStorageMode = 'supabase' | 'json-only';

/**
 * Read the server-side Supabase config for paid marks. Reuses
 * getSupabaseAdminConfig from topicInbox — the env logic lives in
 * exactly one place, and the key is the same one topic replies and
 * payments use. Returns null when the service key is missing. `env`
 * defaults to process.env on Node; the Cloudflare worker passes its
 * own env object. The key value is never logged or put in an error.
 */
export function getSupabasePaidMarksConfig(
  env?: Record<string, string | undefined>
): SupabaseAdminConfig | null {
  return getSupabaseAdminConfig(env);
}

/** 'supabase' when the service key is set, else 'json-only'. */
export function getPaidMarksStorageMode(config: SupabaseAdminConfig | null): PaidMarksStorageMode {
  return config ? 'supabase' : 'json-only';
}

/** True when the permanent Supabase store is configured. */
export function isPaidMarksSupabaseConfigured(config: SupabaseAdminConfig | null): boolean {
  return config !== null;
}

type FetchFn = (
  url: string,
  init?: Record<string, unknown>
) => Promise<{
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  headers?: { get: (name: string) => string | null };
}>;

/** One book's paid state: the admin's Paid toggle, price and note.
 *  A mark with isPaid false is a real "this book is free" mark, not
 *  a missing row — un-marking a book must survive a reload too. */
export interface PaidMark {
  bookId: string;
  isPaid: boolean;
  price?: number;
  paymentNote?: string;
  updatedAt?: string;
}

/** A Supabase paid_marks row (snake_case columns). book_id is the
 *  primary key, so one row per book. */
export interface PaidMarkRow {
  book_id: string;
  is_paid: boolean;
  price: number | string | null;
  payment_note: string | null;
  updated_at: string;
}

function supabasePaidMarkHeaders(serviceKey: string): Record<string, string> {
  return {
    apikey: serviceKey,
    Authorization: `Bearer ${serviceKey}`,
    'Content-Type': 'application/json',
  };
}

async function readJson(res: { ok: boolean; status: number; json: () => Promise<unknown> }): Promise<unknown> {
  try {
    return await res.json();
  } catch {
    return null;
  }
}

function toArray(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? (value as Record<string, unknown>[]) : [];
}

/** One book's paid state, as the Supabase row needs it. A null
 *  price from the client (the admin clearing the price) becomes
 *  "no price", never a stale one. Shared by both servers. */
export function paidMarkFromBook(book: any): PaidMark | null {
  if (!book || typeof book.id !== 'string' || !book.id) return null;
  const isPaid = book.isPaid === true;
  const price = typeof book.price === 'number' && Number.isFinite(book.price) && book.price > 0
    ? book.price
    : undefined;
  const paymentNote =
    typeof book.paymentNote === 'string' && book.paymentNote.trim()
      ? book.paymentNote.trim().slice(0, 500)
      : undefined;
  // A free book carries no price or note — otherwise a stale price
  // would come back with the book if it is ever marked paid again.
  return {
    bookId: book.id,
    isPaid,
    ...(isPaid && price !== undefined ? { price } : {}),
    ...(isPaid && paymentNote !== undefined ? { paymentNote } : {}),
  };
}

/** Map one Supabase row back to the app's PaidMark. Bad rows are
 *  dropped by the caller. */
export function paidMarkRowToMark(row: Record<string, unknown>): PaidMark | null {
  if (!row || typeof row.book_id !== 'string' || !row.book_id) return null;
  const price = row.price === null || row.price === undefined ? undefined : Number(row.price);
  const mark: PaidMark = {
    bookId: row.book_id,
    isPaid: row.is_paid === true,
    ...(price !== undefined && Number.isFinite(price) && price > 0 ? { price } : {}),
    ...(typeof row.payment_note === 'string' && row.payment_note ? { paymentNote: row.payment_note } : {}),
    ...(typeof row.updated_at === 'string' ? { updatedAt: row.updated_at } : {}),
  };
  return mark;
}

/** Map an app PaidMark to a Supabase row for upsert. The price is
 *  null when the book is free or has no price — a null price never
 *  means "keep the old price", it means "no price". */
export function paidMarkToRow(mark: PaidMark): Record<string, unknown> {
  return {
    book_id: mark.bookId,
    is_paid: mark.isPaid,
    price: mark.isPaid && mark.price !== undefined && Number.isFinite(mark.price) && mark.price > 0 ? mark.price : null,
    payment_note: mark.isPaid && mark.paymentNote ? mark.paymentNote : null,
    updated_at: mark.updatedAt || new Date().toISOString(),
  };
}

/**
 * Save one book's paid state in Supabase (insert or update — the
 * table's primary key is book_id, so re-marking the same book
 * overwrites its row instead of adding another). Returns { ok,
 * mark? } — mark is the saved state mapped back. Throws
 * SupabaseAdminError when Supabase answers badly. Callers treat a
 * throw as best-effort: the catalog save already happened, so the
 * admin still gets a success answer, with paidMarksSaved:false.
 */
export async function upsertPaidMarkToSupabase(
  fetchImpl: FetchFn,
  config: SupabaseAdminConfig,
  mark: PaidMark
): Promise<{ ok: boolean; mark?: PaidMark }> {
  const res = await fetchImpl(`${config.url}/rest/v1/paid_marks?on_conflict=book_id`, {
    method: 'POST',
    headers: {
      ...supabasePaidMarkHeaders(config.serviceKey),
      Prefer: 'resolution=merge-duplicates,return=representation',
    },
    body: JSON.stringify(paidMarkToRow(mark)),
  });
  if (!res.ok) {
    throw new SupabaseAdminError('Could not save this paid mark in Supabase.', res.status);
  }
  const rows = toArray(await readJson(res));
  const saved = rows.length > 0 ? paidMarkRowToMark(rows[0]) : null;
  return { ok: true, mark: saved || undefined };
}

/**
 * Delete one book's paid mark from Supabase — used when the admin
 * deletes the book itself, so a later book re-added with the same id
 * does not inherit the old mark. Best-effort: throws
 * SupabaseAdminError when Supabase answers badly, and the caller
 * only logs it. A leftover row is harmless (marks only apply to
 * books that are in the catalog), so a failure here never fails
 * the delete.
 */
export async function deletePaidMarkFromSupabase(
  fetchImpl: FetchFn,
  config: SupabaseAdminConfig,
  bookId: string
): Promise<{ ok: boolean }> {
  const res = await fetchImpl(
    `${config.url}/rest/v1/paid_marks?book_id=eq.${encodeURIComponent(bookId)}`,
    { method: 'DELETE', headers: supabasePaidMarkHeaders(config.serviceKey) }
  );
  if (!res.ok) {
    throw new SupabaseAdminError('Could not delete this paid mark in Supabase.', res.status);
  }
  return { ok: true };
}

/**
 * List every paid mark from Supabase (max 1000 — one row per book,
 * so this covers the whole library). Throws SupabaseAdminError
 * when Supabase answers badly — the caller falls back to the
 * catalog file as-is.
 */
export async function listPaidMarksFromSupabase(
  fetchImpl: FetchFn,
  config: SupabaseAdminConfig
): Promise<PaidMark[]> {
  const res = await fetchImpl(
    `${config.url}/rest/v1/paid_marks?select=*&order=updated_at.desc&limit=1000`,
    { headers: supabasePaidMarkHeaders(config.serviceKey) }
  );
  if (!res.ok) {
    throw new SupabaseAdminError('Could not load paid marks from Supabase.', res.status);
  }
  const marks: PaidMark[] = [];
  for (const row of toArray(await readJson(res))) {
    const mark = paidMarkRowToMark(row);
    if (mark) marks.push(mark);
  }
  return marks;
}

/**
 * Overlay paid marks onto a list of books. Pure — the input books
 * are never mutated. A mark wins over the book's own fields: a paid
 * mark makes the book paid (price/note from the mark when present,
 * else the book's own), and a free mark makes the book free and
 * clears its price and note. Books with no mark are returned
 * unchanged. This is the reload fix: even when the catalog file on
 * disk still says free, the Supabase mark makes the book paid again.
 */
export function applyPaidMarksToBooks(books: any[], marks: PaidMark[]): any[] {
  if (!marks || marks.length === 0) return books;
  const byId = new Map(marks.map((m) => [m.bookId, m]));
  return (books || []).map((book: any) => {
    const mark = byId.get(book?.id);
    if (!mark) return book;
    if (mark.isPaid) {
      return {
        ...book,
        isPaid: true,
        ...(mark.price !== undefined ? { price: mark.price } : {}),
        ...(mark.paymentNote !== undefined ? { paymentNote: mark.paymentNote } : {}),
      };
    }
    const { price: _price, paymentNote: _note, ...rest } = book;
    return { ...rest, isPaid: false };
  });
}

/**
 * Overlay paid marks onto a whole catalog ({ folders, books, ... }).
 * Pure — the input catalog is never mutated. Folders, order and
 * everything else pass through untouched.
 */
export function mergePaidMarksIntoCatalog(catalog: any, marks: PaidMark[]): any {
  if (!catalog || typeof catalog !== 'object') return catalog;
  if (!marks || marks.length === 0) return catalog;
  return { ...catalog, books: applyPaidMarksToBooks(catalog.books || [], marks) };
}
