/*
 * First-party multi-layer anti-spam guard for public forms (/contact, /find-my-oil, /professionals, launch signup).
 * Server-only: uses node:crypto and SQLite rate_limits for single-use nonce tracking. Never import from client components.
 *
 * Deliberately NOT used on /withdraw (Art. 3za Law 2251/1994): legal withdrawal declarations are never silently dropped.
 *
 * Layers:
 *  1. Honeypot fields (legacy `website` + off-screen non-zero-sized `fax_number`).
 *  2. Server-signed challenge token bound to the specific form, carrying a single-use nonce and render timestamp.
 *  3. Minimum fill time (stops instant POST / automated submitters) + 90-minute expiry with smooth refresh for real visitors.
 *  4. First-party SHA-256 Proof-of-Work solved invisibly in the browser (stops raw-HTTP bots with zero external requests/cookies).
 *  5. Single-use nonce burned in SQLite `rate_limits` on accepted or spam-dropped submissions (stops token replay; no DB migration).
 *  6. Conservative content & field heuristics (blocks digits-only names, unsubscribe footers, HTML/BBCode link spam,
 *     multiple external URLs, and cold-outreach marketing pitches while allowing real Greek/English enquiries and oilcenter.gr links).
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { AUTH_SECRET_PROBLEM, resolveAuthSecret } from '@/lib/auth/secret';
import { FORM_GUARD_FIELDS, hasLeadingZeroBits, type FormChallenge, type ProtectedForm } from '@/lib/pow';
import { peekLimit, rateLimit } from '@/lib/rate-limit';

// Strictly shorter than rate-limit.ts SWEEP_AGE_MS (2 h) so a consumed nonce is never swept while its token is still valid.
export const CHALLENGE_TTL_MS = 90 * 60 * 1000;
export const DEFAULT_POW_DIFFICULTY = 15;
export const EXPIRED_FORM_MESSAGE = 'Η σελίδα έμεινε ανοιχτή πολλή ώρα. Πατήστε ξανά αποστολή.';

export const MIN_FILL_MS: Record<ProtectedForm, number> = {
  contact: 2_500,
  'oil-finder': 3_000,
  quote: 3_000,
  'launch-signup': 1_500,
};

type ChallengePayload = {
  v: 1;
  form: ProtectedForm;
  nonce: string;
  salt: string;
  diff: number;
  iat: number;
  exp: number;
};

export type SpamReason =
  | 'honeypot'
  | 'invalid_token'
  | 'too_fast'
  | 'invalid_pow'
  | 'replay'
  | 'unsubscribe'
  | 'html_links'
  | 'multiple_urls'
  | 'outreach_url'
  | 'outreach_pitch';

export type GuardVerification =
  | { status: 'ok'; nonce: string }
  | { status: 'expired'; freshChallenge: FormChallenge }
  | { status: 'spam'; reason: SpamReason };

function signingKey(): Buffer {
  const key = resolveAuthSecret(process.env);
  if (!key) throw new Error(AUTH_SECRET_PROBLEM);
  return Buffer.from(key);
}

const mac = (body: string) => createHmac('sha256', signingKey()).update(`form-guard:${body}`).digest('base64url');

/**
 * Issues a signed challenge token for one public form render.
 * `backdateMs` is used only when refreshing a validly-signed expired token so a real visitor can re-submit immediately.
 */
export function createFormChallenge(
  form: ProtectedForm,
  options?: { now?: number; difficulty?: number; backdateMs?: number },
): FormChallenge {
  const now = options?.now ?? Date.now();
  const diff = options?.difficulty ?? DEFAULT_POW_DIFFICULTY;
  const backdate = Math.max(0, options?.backdateMs ?? 0);
  const payload: ChallengePayload = {
    v: 1,
    form,
    nonce: randomBytes(16).toString('base64url'),
    salt: randomBytes(16).toString('hex'),
    diff,
    iat: now - backdate,
    exp: now + CHALLENGE_TTL_MS,
  };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return { token: `${body}.${mac(body)}`, salt: payload.salt, difficulty: diff };
}

function parseSignedChallenge(token: unknown, expectedForm: ProtectedForm): ChallengePayload | null {
  if (typeof token !== 'string' || token.length < 20 || token.length > 2_000) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1), 'base64url');
  const expected = Buffer.from(mac(body), 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;

  let payload: Partial<ChallengePayload>;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<ChallengePayload>;
  } catch {
    return null;
  }

  if (
    payload.v !== 1 ||
    payload.form !== expectedForm ||
    typeof payload.nonce !== 'string' ||
    payload.nonce.length < 16 ||
    typeof payload.salt !== 'string' ||
    !/^[0-9a-f]{16,64}$/.test(payload.salt) ||
    typeof payload.diff !== 'number' ||
    !Number.isInteger(payload.diff) ||
    payload.diff < 0 ||
    payload.diff > 24 ||
    typeof payload.iat !== 'number' ||
    !Number.isFinite(payload.iat) ||
    typeof payload.exp !== 'number' ||
    !Number.isFinite(payload.exp)
  ) {
    return null;
  }

  return payload as ChallengePayload;
}

function fieldString(formData: FormData, key: string): string {
  const v = formData.get(key);
  return typeof v === 'string' ? v : '';
}

/**
 * Verifies the honeypots, signed challenge token, fill time, SHA-256 PoW, and whether the nonce is still unused.
 * Does NOT consume the nonce yet: call `consumeFormNonce(guard.nonce)` only after field validation passes, so a
 * visitor who fixes a typo can re-submit without starting over.
 */
export async function verifyFormGuard(form: ProtectedForm, formData: FormData, now = Date.now()): Promise<GuardVerification> {
  // 1. Honeypots
  if (fieldString(formData, FORM_GUARD_FIELDS.honeypotWebsite).trim() !== '' || fieldString(formData, FORM_GUARD_FIELDS.honeypotFax).trim() !== '') {
    return { status: 'spam', reason: 'honeypot' };
  }

  // 2. Signed token bound to this form
  const payload = parseSignedChallenge(formData.get(FORM_GUARD_FIELDS.token), form);
  if (!payload) return { status: 'spam', reason: 'invalid_token' };

  // 3. Expiry (validly signed token left open > 90 min → friendly refresh for a real visitor)
  if (now > payload.exp) {
    return { status: 'expired', freshChallenge: createFormChallenge(form, { now, backdateMs: MIN_FILL_MS[form] }) };
  }

  // 4. Fill time (also reject future-dated tokens beyond 5 s clock skew)
  const elapsed = now - payload.iat;
  if (elapsed < MIN_FILL_MS[form] || payload.iat > now + 5_000) {
    return { status: 'spam', reason: 'too_fast' };
  }

  // 5. Proof-of-Work
  const pow = fieldString(formData, FORM_GUARD_FIELDS.pow).trim();
  if (!/^\d{1,10}$/.test(pow)) return { status: 'spam', reason: 'invalid_pow' };
  const digest = createHash('sha256').update(`${payload.salt}:${pow}`).digest();
  if (!hasLeadingZeroBits(digest, payload.diff)) return { status: 'spam', reason: 'invalid_pow' };

  // 6. Read-only replay check (atomic burn happens in consumeFormNonce once validation passes)
  if (!(await peekLimit(`form-nonce:${payload.nonce}`, 1, CHALLENGE_TTL_MS)).ok) {
    return { status: 'spam', reason: 'replay' };
  }

  return { status: 'ok', nonce: payload.nonce };
}

/** Atomically burns a single-use challenge nonce; returns false if already consumed (replay / concurrent double-submit). */
export async function consumeFormNonce(nonce: string): Promise<boolean> {
  return (await rateLimit(`form-nonce:${nonce}`, 1, CHALLENGE_TTL_MS)).ok;
}

/** True when a person's name contains at least two Unicode letters (rejects digits-only bot IDs like "249431827"). */
export function hasPersonNameLetters(value: string): boolean {
  return /\p{L}.*\p{L}/u.test(value);
}

// ─── Conservative content spam heuristics for public enquiry forms ────────────
const URL_PATTERN = /(?:https?:\/\/[^\s<>"')\]}]+|(?<![@\w/])www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s<>"')\]}]*)?)/gi;

const OWN_DOMAINS = new Set(['oilcenter.gr', 'www.oilcenter.gr']);

function isOwnDomainUrl(raw: string): boolean {
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    const host = url.hostname.toLowerCase();
    return OWN_DOMAINS.has(host) || host.endsWith('.oilcenter.gr');
  } catch {
    return false;
  }
}

/** Extracts external URLs (ignoring oilcenter.gr links so customers can paste our own product pages). */
export function extractExternalUrls(text: string): string[] {
  const matches = text.match(URL_PATTERN) ?? [];
  return matches.filter((u) => !isOwnDomainUrl(u));
}

// Unmistakable cold-outreach unsubscribe / opt-out markers (never written by a real lubricants customer)
const UNSUBSCRIBE_PATTERNS = [
  /\bunsubscribe\b/i,
  /\bopt[- ]?out\b/i,
  /[?&](?:d|domain|site|host)=oilcenter\.gr\b/i,
  /\bremove\s+(?:me|yourself|your\s+(?:site|domain|email))\s+from\b/i,
];

// HTML / BBCode markup link injection
const MARKUP_LINK_PATTERN = /<a\s+[^>]*href\s*=|\[url(?:\s*=|\])/i;

// Commercial contact-form outreach pitch signals (require >=2 distinct matches, or >=1 paired with an external URL)
const OUTREACH_PATTERNS = [
  /(?:your\s+(?:website|contact)\s+form|filled\s+(?:in|out)\s+your\s+(?:contact\s+)?form|note\s+about\s+your\s+website)/i,
  /(?:ai\s+voice\s+agent|lead\s+generation|online\s+leads?\b|boost\s+(?:your\s+)?(?:leads|sales|traffic|ranking))/i,
  /(?:first\s+\d+\s+days\s+(?:are\s+)?free|no\s+credit\s+card\s+(?:is\s+)?(?:needed|required)|free\s+trial|on\s+our\s+basic\s+plan)/i,
  /(?:seo\s+(?:services?|agency|audit|package)|first\s+page\s+of\s+google|google\s+rankings?|domain\s+authority|guest\s+posts?|backlinks?)/i,
  /(?:web\s+design\s+services?|redesign\s+your\s+website|increase\s+your\s+(?:traffic|conversions|roi)|book\s+a\s+(?:demo|free\s+call|discovery\s+call))/i,
  /(?:not\s+a\s+fit\?|if\s+you(?:'d|\s+would)\s+rather\s+not\s+hear|stop\s+receiving\s+(?:these|emails|messages))/i,
];

/**
 * Checks an enquiry's subject and message for obvious contact-form marketing spam.
 * Returns a short reason code when blocked, or null when the message looks legitimate.
 */
export function detectEnquirySpam(input: { subject?: string | null; message?: string | null }): SpamReason | null {
  const text = [input.subject, input.message].filter(Boolean).join('\n');
  if (!text.trim()) return null;

  if (UNSUBSCRIBE_PATTERNS.some((re) => re.test(text))) return 'unsubscribe';
  if (MARKUP_LINK_PATTERN.test(text)) return 'html_links';

  const externalUrls = extractExternalUrls(text);
  if (externalUrls.length >= 2) return 'multiple_urls';

  const outreachHits = OUTREACH_PATTERNS.reduce((n, re) => n + (re.test(text) ? 1 : 0), 0);
  if (externalUrls.length >= 1 && outreachHits >= 1) return 'outreach_url';
  if (outreachHits >= 2) return 'outreach_pitch';

  return null;
}

/** Logs a single redacted line with no PII (no email, name, subject or IP) for operational visibility. */
export function logBlockedSpam(form: ProtectedForm, reason: SpamReason): void {
  console.info(`[spam] blocked ${form} submission (${reason})`);
}

/** Field names owned by the guard, filtered out when echoing typed values back after a validation error. */
export const GUARD_FIELD_NAMES = new Set<string>(Object.values(FORM_GUARD_FIELDS));
