import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { db } from '@/lib/db';

/*
 * Persistent fixed-window limiter.
 *
 * Counters live in SQLite (rate_limits), so a deploy or crash does NOT hand an attacker a fresh set
 * of attempts. The consume-and-read is one UPSERT ... RETURNING: two concurrent try-alls cannot both
 * take the last slot, and SQLite serialises the writes.
 *
 * Fixed windows allow a burst of up to 2× the limit around a window boundary; that is the deliberate
 * trade for a single atomic statement. Most callers use windows of 60 minutes or less; the longest is the 24-hour
 * per-address cap on withdrawal receipts. The attempt budgets are low enough that the boundary burst is not meaningful.
 *
 * Keys are hashed before storage: the table never contains an IP address or an e-mail address.
 */

// A row is swept only once it is older than the LONGEST window in use (24 h, withdraw-to:<email>). Sweeping sooner resets
// that caller's counter mid-window: a 2-hour age once let the 5-a-day receipt cap reach about 60 a day.
const SWEEP_AGE_MS = 25 * 60 * 60 * 1000;
let lastSweep = 0;

export type LimitResult = { ok: boolean; retryAfterSec: number };

export async function rateLimit(key: string, limit: number, windowMs: number): Promise<LimitResult> {
  const hashed = createHash('sha256').update(key).digest('hex');
  const now = Date.now();
  const cutoff = now - windowMs;

  const rows = await db.all<{ hits: number; window_start: number }>(sql`
    INSERT INTO rate_limits ("key", window_start, hits) VALUES (${hashed}, ${now}, 1)
    ON CONFLICT("key") DO UPDATE SET
      hits = CASE WHEN rate_limits.window_start <= ${cutoff} THEN 1 ELSE rate_limits.hits + 1 END,
      window_start = CASE WHEN rate_limits.window_start <= ${cutoff} THEN ${now} ELSE rate_limits.window_start END
    RETURNING hits, window_start
  `);

  const row = rows[0];
  if (!row) return { ok: true, retryAfterSec: 0 };
  const hits = Number(row.hits);
  const windowStart = Number(row.window_start);

  if (now - lastSweep > 60_000) {
    lastSweep = now;
    // Bounded batches: clearing a large table in one statement could hold the write lock for a long time.
    // Housekeeping is best-effort; it must never turn a denied login into an allowed one.
    await db
      .run(sql`DELETE FROM rate_limits WHERE "key" IN (SELECT "key" FROM rate_limits WHERE window_start < ${now - SWEEP_AGE_MS} LIMIT 500)`)
      .catch(() => undefined);
  }

  if (hits <= limit) return { ok: true, retryAfterSec: 0 };
  return { ok: false, retryAfterSec: Math.max(1, Math.ceil((windowStart + windowMs - now) / 1000)) };
}

/** TRUSTED_PROXY_HOPS as a whole number of at least 0; anything that is not a number counts as 0. */
export function proxyHops(value: string | undefined): number {
  return Math.max(0, Math.floor(Number(value) || 0));
}

/**
 * Which address of X-Forwarded-For is the visitor's. `hops` = how many proxies append to the header between the visitor and
 * this app (TRUSTED_PROXY_HOPS). Each of them adds the address it was passed from, so the real client is that many entries from
 * the right: with one proxy it is the LAST entry (whatever stands to its left came from the client and can be forged).
 * Default 0 → leftmost, which is correct on hosts whose edge overwrites the header.
 *
 * Checked on the live Railway host on 2026-11-01: 125 requests to /api/search with a different forged X-Forwarded-For each were
 * counted against ONE address (the 121st got 429), so the edge does not let a visitor choose the address: 0 is right there.
 */
export function pickClientIp(xff: string | null, hops: number, realIp: string | null): string {
  if (xff) {
    const chain = xff.split(',').map((s) => s.trim()).filter(Boolean);
    // `?? chain[0]` matters only when TRUSTED_PROXY_HOPS is set (hops > 0) and the header has fewer entries than that: the request did
    // not come through the proxies, so the leftmost entry is whatever the client wrote. With hops 0 (the Railway setting, checked
    // above) it is the intended answer. Left as it was; if hops is ever set, answering x-real-ip or «local» here would be stricter.
    const ip = hops > 0 ? (chain[chain.length - hops] ?? chain[0]) : chain[0];
    if (ip) return ip;
  }
  return realIp || 'local';
}

export async function clientIp(): Promise<string> {
  const { headers } = await import('next/headers');
  const h = await headers();
  return pickClientIp(h.get('x-forwarded-for'), proxyHops(process.env.TRUSTED_PROXY_HOPS), h.get('x-real-ip'));
}

/**
 * One IPv6 visitor owns a whole /64: count the prefix, or rotating inside it would reset the limit. An IPv4 address written in
 * IPv6 form (::ffff:203.0.113.5, as a dual-stack proxy may pass it on) is that IPv4 address, not a /64 shared by every IPv4 visitor.
 */
export function ipKey(ip: string): string {
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip.trim());
  if (mapped) return mapped[1];
  if (!ip.includes(':')) return ip;
  const full = ip.split('%')[0];
  const [head, tail = ''] = full.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = full.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return `${groups.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

/**
 * Budgets on top of the per-IP+account keys above. A per-IP+email key stops one attacker hammering ONE account,
 * but password spraying — few tries against MANY e-mails from one machine — would never trip it. Every login
 * attempt also spends from a per-IP pool, so an attacker runs out after `ipLimit` tries across ALL accounts.
 * Checked BEFORE the credential is verified; a failed attempt is what a budget is for, and a successful one
 * spending a hit costs a real user nothing in practice.
 */
export async function loginBudgets(name: string, ipLimit: number, windowMs: number): Promise<LimitResult> {
  const ip = await clientIp();
  return rateLimit(`${name}:ip:${ip}`, ipLimit, windowMs);
}

/**
 * Read-only look at a counter: is `key` already at its limit? Spends nothing. Used for counters that only FAILURES move,
 * where the check has to happen before the credential is verified and the count after it.
 */
export async function peekLimit(key: string, limit: number, windowMs: number): Promise<LimitResult> {
  const hashed = createHash('sha256').update(key).digest('hex');
  const now = Date.now();
  const rows = await db.all<{ hits: number; window_start: number }>(sql`SELECT hits, window_start FROM rate_limits WHERE "key" = ${hashed}`);
  const row = rows[0];
  if (!row || Number(row.window_start) <= now - windowMs || Number(row.hits) < limit) return { ok: true, retryAfterSec: 0 };
  return { ok: false, retryAfterSec: Math.max(1, Math.ceil((Number(row.window_start) + windowMs - now) / 1000)) };
}

/*
 * The only account-wide limit on password guessing. It counts FAILED passwords only, from any address, and is high on purpose:
 * a limit that every attempt spends (the old per-account key) lets anyone who knows an e-mail address lock that person out
 * with a few requests. The per-address limits above are what stop one machine; this one stops many machines guessing at one
 * account, and takes ~50 failures an hour to trip. It counts attempts on addresses that have no account too, so reaching it
 * tells nothing about whether the account exists.
 */
const ACCOUNT_FAILURES = 50;
const ACCOUNT_FAILURE_WINDOW_MS = 60 * 60 * 1000;
export const accountFailuresBlocked = (scope: string, email: string) => peekLimit(`${scope}-fail:account:${email}`, ACCOUNT_FAILURES, ACCOUNT_FAILURE_WINDOW_MS);
export const recordAccountFailure = (scope: string, email: string) => rateLimit(`${scope}-fail:account:${email}`, ACCOUNT_FAILURES, ACCOUNT_FAILURE_WINDOW_MS);
