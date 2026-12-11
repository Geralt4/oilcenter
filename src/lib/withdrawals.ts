import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { and, count, eq, inArray, isNull, notInArray } from 'drizzle-orm';
import { z } from 'zod';
import { AUTH_SECRET_PROBLEM, resolveAuthSecret } from '@/lib/auth/secret';
import { db } from '@/lib/db';
import { orderEvents, orders, withdrawalMails, withdrawals, type Order, type OrderStatus, type WithdrawalOutcome, type WithdrawalVerification } from '@/lib/db/schema';
import type { Executor } from '@/lib/payments/attempts';
import { safeEqual } from '@/lib/secure-compare';
import { athensEndOfDayAfter, formatAthensDate, formatPrice } from '@/lib/utils';
import { WITHDRAWAL_WINDOW_DAYS } from '@/lib/withdrawal-labels';

/*
 * The withdrawal function (Art. 3za Law 2251/1994 / Art. 11a Directive 2011/83/EU): a buyer withdraws from a purchase online,
 * in two steps, and gets a receipt with the exact date and time.
 *
 * Rules this file keeps:
 *  - It does not depend on COMMERCE_ENABLED, the «online παραγγελίες» box or an admin session: a closed checkout must not
 *    close the way out of a purchase already made.
 *  - A declaration is never refused and never silently dropped. Late, unmatched or odd ones are stored and shown to the owner.
 *  - The statement is stored exactly as the buyer confirmed it. The review step signs what it showed (signReview), so the
 *    confirmation cannot carry different fields, and a replay of the same confirmation returns the original record.
 *  - A matched declaration puts an open order on hold (withdrawalHold): no new card payment, no move towards shipping or
 *    pickup, no automatic release, until the owner resolves every declaration on it.
 */

export const VERIFICATION_LABELS: Record<WithdrawalVerification, string> = {
  token: 'από τον σύνδεσμο της παραγγελίας',
  account: 'από τον λογαριασμό του πελάτη',
  number_email: 'με αριθμό παραγγελίας και e-mail',
  none: 'χωρίς αντιστοίχιση σε παραγγελία',
};

export const OUTCOME_LABELS: Record<WithdrawalOutcome, string> = {
  refunded_full: 'Επιστράφηκαν όλα τα χρήματα',
  refunded_partial: 'Επιστράφηκε μέρος των χρημάτων',
  cancelled_unpaid: 'Ακυρώθηκε χωρίς πληρωμή (δεν υπήρχε κάτι να επιστραφεί)',
  not_eligible: 'Δεν ισχύει δικαίωμα υπαναχώρησης',
  withdrawn_by_customer: 'Ο πελάτης την ανακάλεσε',
  duplicate: 'Διπλή δήλωση',
  invalid: 'Άκυρη ή ανεπιθύμητη (spam)',
};

// ─── Input ───────────────────────────────────────────────────────────────────
/** «oc 10002», «10002», «OC10002» → «OC-10002»; anything else is kept as typed (upper case, no spaces) */
export function normalizeOrderNumber(input: string): string {
  const s = input.toUpperCase().replace(/\s/g, '');
  if (/^\d{4,}$/.test(s)) return `OC-${s}`;
  const m = /^OC-?(\d+)$/.exec(s);
  return m ? `OC-${m[1]}` : s;
}

export const WithdrawalInputSchema = z
  .object({
    fullName: z.string().trim().min(2, 'Συμπληρώστε το ονοματεπώνυμό σας').max(120, 'Το όνομα είναι πολύ μεγάλο'),
    email: z.string().trim().toLowerCase().email('Μη έγκυρο e-mail').max(160, 'Το e-mail είναι πολύ μεγάλο'),
    orderNumber: z.string().trim().max(40, 'Ο αριθμός είναι πολύ μεγάλος').transform(normalizeOrderNumber),
    purchaseDescription: z.string().trim().max(500, 'Έως 500 χαρακτήρες'),
    note: z.string().trim().max(2000, 'Έως 2.000 χαρακτήρες'),
  })
  .superRefine((v, ctx) => {
    // the declaration has to say WHICH purchase: the order number, or a few words when the buyer does not have it
    if (!v.orderNumber && !v.purchaseDescription) {
      ctx.addIssue({ code: 'custom', path: ['orderNumber'], message: 'Συμπληρώστε τον αριθμό της παραγγελίας ή περιγράψτε την αγορά (ημερομηνία, προϊόντα).' });
    }
  });

export type WithdrawalSource = 'order_page' | 'public_form';
export type WithdrawalDraft = z.output<typeof WithdrawalInputSchema> & {
  source: WithdrawalSource;
  /** the order page's secret link, only when the buyer opened the page with it (it is already in their address bar) */
  token: string | null;
};

// ─── The signed review step ──────────────────────────────────────────────────
const REVIEW_TTL_MS = 2 * 60 * 60 * 1000;
type ReviewPayload = { v: 1; key: string; exp: number; draft: WithdrawalDraft };

function signingKey(): Buffer {
  const key = resolveAuthSecret(process.env);
  if (!key) throw new Error(AUTH_SECRET_PROBLEM);
  return Buffer.from(key);
}
const mac = (body: string) => createHmac('sha256', signingKey()).update(`withdrawal-review:${body}`).digest('base64url');

/** What the confirmation step posts back: the reviewed statement and a fresh submission key, signed together. */
export function signReview(draft: WithdrawalDraft, now = Date.now()): string {
  const payload: ReviewPayload = { v: 1, key: randomBytes(18).toString('base64url'), exp: now + REVIEW_TTL_MS, draft };
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `${body}.${mac(body)}`;
}

export type ReviewCheck = { ok: true; key: string; draft: WithdrawalDraft } | { ok: false; reason: 'invalid' | 'expired' };

export function verifyReview(token: unknown, now = Date.now()): ReviewCheck {
  if (typeof token !== 'string' || token.length > 16_000) return { ok: false, reason: 'invalid' };
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return { ok: false, reason: 'invalid' };
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1), 'base64url');
  const expected = Buffer.from(mac(body), 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'invalid' };
  let payload: ReviewPayload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as ReviewPayload;
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (payload?.v !== 1 || typeof payload.key !== 'string' || payload.key.length < 20 || typeof payload.exp !== 'number' || !payload.draft) return { ok: false, reason: 'invalid' };
  // the expiry is checked only for a statement not stored yet: the caller looks a replay up by its key first (see the action)
  if (payload.exp < now) return { ok: false, reason: 'expired' };
  // signed by us, so it was valid when signed; parsed again so a schema change since cannot slip an old shape through
  const parsed = WithdrawalInputSchema.safeParse(payload.draft);
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  const source: WithdrawalSource = payload.draft.source === 'order_page' ? 'order_page' : 'public_form';
  const draftToken = typeof payload.draft.token === 'string' && payload.draft.token.length > 10 ? payload.draft.token : null;
  return { ok: true, key: payload.key, draft: { ...parsed.data, source, token: draftToken } };
}

/** The submission key inside a token whose signature holds, expired or not: lets a late replay find its stored record. */
export function reviewKeyOf(token: unknown): string | null {
  if (typeof token !== 'string' || token.length > 16_000) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1), 'base64url');
  const expected = Buffer.from(mac(body), 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const key = (JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as Partial<ReviewPayload>).key;
    return typeof key === 'string' ? key : null;
  } catch {
    return null;
  }
}

// ─── Matching a declaration to an order ──────────────────────────────────────
export type OrderMatch = { order: Order; verification: Exclude<WithdrawalVerification, 'none'> } | null;

/**
 * Which order the declaration is about, and how sure we are. The order page's secret link or the buyer's own account is
 * proof; order number + the order's e-mail is the same proof the public order look-up (/order-status) already accepts.
 * Anything else is stored unmatched for the owner to attach by hand.
 */
export async function matchOrder(draft: Pick<WithdrawalDraft, 'orderNumber' | 'email' | 'token'>, customerId: number | null, exec: Executor = db): Promise<OrderMatch> {
  if (!draft.orderNumber) return null;
  const [order] = await exec.select().from(orders).where(eq(orders.number, draft.orderNumber));
  if (!order) return null;
  if (draft.token && safeEqual(draft.token, order.accessToken)) return { order, verification: 'token' };
  if (customerId !== null && order.customerId === customerId) return { order, verification: 'account' };
  if (order.email.trim().toLowerCase() === draft.email.trim().toLowerCase()) return { order, verification: 'number_email' };
  return null;
}

/** The receipt may list the order's products and amounts only when it goes to the order's own e-mail address. */
export function receiptMayShowOrder(withdrawal: { email: string }, order: { email: string } | null | undefined): boolean {
  return Boolean(order) && order!.email.trim().toLowerCase() === withdrawal.email.trim().toLowerCase();
}

// ─── Hold ────────────────────────────────────────────────────────────────────
const CLOSED: OrderStatus[] = ['cancelled', 'completed'];

/** Holds an order that is still open and not yet received; says whether it did. */
export async function setHoldIfOpen(orderId: number, exec: Executor): Promise<boolean> {
  const held = await exec
    .update(orders)
    .set({ withdrawalHold: true })
    .where(and(eq(orders.id, orderId), eq(orders.withdrawalHold, false), notInArray(orders.status, CLOSED), isNull(orders.receivedAt)))
    .returning({ id: orders.id });
  if (held.length === 0) return false;
  await exec.insert(orderEvents).values({
    orderId,
    type: 'withdrawal',
    message: 'Η παραγγελία μπήκε σε αναμονή λόγω υπαναχώρησης: δεν ξεκινά νέα πληρωμή με κάρτα, δεν ακυρώνεται αυτόματα και δεν προχωρά σε αποστολή ή παραλαβή μέχρι να χειριστείτε τη δήλωση.',
    actor: 'system',
  });
  return true;
}

/** Read fresh, after a payment was settled: the declaration (and the webhook) may have landed after the order was loaded. */
export async function onWithdrawalHold(orderId: number): Promise<boolean> {
  const [row] = await db.select({ hold: orders.withdrawalHold }).from(orders).where(eq(orders.id, orderId));
  return Boolean(row?.hold);
}

/** Lifts the hold once NO unresolved declaration is left on the order. */
export async function releaseHoldIfResolved(orderId: number, exec: Executor): Promise<boolean> {
  const [open] = await exec.select({ n: count() }).from(withdrawals).where(and(eq(withdrawals.orderId, orderId), isNull(withdrawals.resolvedAt)));
  if (open.n > 0) return false;
  const lifted = await exec.update(orders).set({ withdrawalHold: false }).where(and(eq(orders.id, orderId), eq(orders.withdrawalHold, true))).returning({ id: orders.id });
  if (lifted.length === 0) return false;
  await exec.insert(orderEvents).values({ orderId, type: 'withdrawal', message: 'Η αναμονή λόγω υπαναχώρησης έληξε: όλες οι δηλώσεις έχουν χειριστεί.', actor: 'system' });
  return true;
}

// ─── Recording ───────────────────────────────────────────────────────────────
export type RecordedWithdrawal = { id: number; reference: string; submittedAt: Date; replay: boolean };

export async function findBySubmissionKey(key: string): Promise<RecordedWithdrawal | null> {
  const [row] = await db.select({ id: withdrawals.id, reference: withdrawals.reference, submittedAt: withdrawals.submittedAt }).from(withdrawals).where(eq(withdrawals.submissionKey, key));
  return row ? { ...row, replay: true } : null;
}

/** drizzle wraps the driver's error: SQLite's own message («UNIQUE constraint failed: withdrawals.submission_key») sits on `.cause` */
function isUniqueViolation(err: unknown, column: string): boolean {
  for (let e: unknown = err, depth = 0; e && depth < 5; e = (e as { cause?: unknown }).cause, depth++) {
    const text = e instanceof Error ? e.message : String(e);
    if (text.includes('UNIQUE') && text.includes(column)) return true;
  }
  return false;
}

/**
 * Stores a confirmed declaration: the record, the order's history line and hold when it matched, and its mails, in ONE
 * transaction. The same submission key twice (a double click, a lost reply, two tabs) returns the first record.
 * Mails are only queued here; the caller sends them after replying (lib/withdrawal-mail.ts), the sweep retries.
 */
export async function recordWithdrawal(key: string, draft: WithdrawalDraft, customerId: number | null, now = new Date()): Promise<RecordedWithdrawal> {
  const earlier = await findBySubmissionKey(key);
  if (earlier) return earlier;
  try {
    return await db.transaction(async (tx) => {
      const match = await matchOrder(draft, customerId, tx);
      const [row] = await tx
        .insert(withdrawals)
        .values({
          reference: `TMP-${randomBytes(9).toString('hex')}`,
          submissionKey: key,
          orderId: match?.order.id ?? null,
          verification: match?.verification ?? 'none',
          fullName: draft.fullName,
          email: draft.email,
          orderNumberGiven: draft.orderNumber || null,
          purchaseDescription: draft.purchaseDescription || null,
          note: draft.note || null,
          source: draft.source,
          submittedAt: now,
        })
        .returning({ id: withdrawals.id });
      const reference = `W-${String(row.id).padStart(4, '0')}`;
      await tx.update(withdrawals).set({ reference }).where(eq(withdrawals.id, row.id));

      if (match) {
        await tx.insert(orderEvents).values({
          orderId: match.order.id,
          type: 'withdrawal',
          message: `Δήλωση υπαναχώρησης ${reference} (${VERIFICATION_LABELS[match.verification]}, απόδειξη στο ${draft.email}).${draft.note ? ` Σχόλιο: ${draft.note}` : ''}`,
          actor: 'customer',
        });
        await setHoldIfOpen(match.order.id, tx);
      }

      const mails: Array<typeof withdrawalMails.$inferInsert> = [
        { withdrawalId: row.id, kind: 'receipt', toEmail: draft.email },
        { withdrawalId: row.id, kind: 'shop_notice', toEmail: null },
      ];
      // someone used the order's link or account but typed another address: the order's own address hears about it too
      if (match && !receiptMayShowOrder(draft, match.order)) mails.push({ withdrawalId: row.id, kind: 'owner_notice', toEmail: match.order.email });
      await tx.insert(withdrawalMails).values(mails);

      return { id: row.id, reference, submittedAt: now, replay: false };
    });
  } catch (err) {
    if (isUniqueViolation(err, 'submission_key')) {
      const first = await findBySubmissionKey(key);
      if (first) return first;
    }
    throw err;
  }
}

// ─── The owner's side ────────────────────────────────────────────────────────
/** What the declarations of this order have already refunded in part (resolved as «Επιστράφηκε μέρος των χρημάτων»), in cents. */
export async function partialRefundsCents(orderId: number, exec: Executor = db): Promise<number> {
  const rows = await exec
    .select({ cents: withdrawals.refundCents })
    .from(withdrawals)
    .where(and(eq(withdrawals.orderId, orderId), eq(withdrawals.outcome, 'refunded_partial')));
  return rows.reduce((sum, r) => sum + (r.cents ?? 0), 0);
}

export const REFUND_OUTCOMES: readonly WithdrawalOutcome[] = ['refunded_full', 'refunded_partial'];

export type ResolveResult =
  | { ok: true; refundMail: 'queued' | 'already_notified' | 'not_asked' | 'none' }
  | { ok: false; message: string };

/**
 * The owner has dealt with a declaration. For a refund the amount is kept (required for a part; for «all» it defaults to what
 * the order still has to give back) and, when `notify`, a refund notice for the buyer is queued in the same transaction: to the
 * order's address, or to the typed one when there is no order. A full refund mails only once per order: the order page may
 * already have told the buyer (orders.refundNotifiedAt), and then nothing is queued and the history says why.
 */
export async function resolveWithdrawal(
  id: number,
  outcome: WithdrawalOutcome,
  note: string | null,
  actor: string,
  refund: { cents: number | null; notify: boolean } = { cents: null, notify: false },
): Promise<ResolveResult> {
  return db.transaction(async (tx) => {
    const [w] = await tx.select().from(withdrawals).where(eq(withdrawals.id, id));
    if (!w || w.resolvedAt) return { ok: false, message: 'Η δήλωση έχει ήδη διεκπεραιωθεί.' };
    const [order] = w.orderId !== null ? await tx.select().from(orders).where(eq(orders.id, w.orderId)) : [];
    const isRefund = REFUND_OUTCOMES.includes(outcome);
    const remaining = order ? Math.max(order.totalCents - (await partialRefundsCents(order.id, tx)), 0) : null;
    let refundCents: number | null = null;
    if (isRefund) {
      if (refund.cents !== null && refund.cents <= 0) return { ok: false, message: 'Το ποσό επιστροφής πρέπει να είναι μεγαλύτερο από 0.' };
      if (outcome === 'refunded_partial' && refund.cents === null) return { ok: false, message: 'Γράψτε το ποσό που επιστρέψατε.' };
      if (refund.cents !== null && remaining !== null && refund.cents > remaining) {
        return { ok: false, message: `Το ποσό είναι μεγαλύτερο από όσο μένει να επιστραφεί για την παραγγελία (${formatPrice(remaining)}).` };
      }
      refundCents = refund.cents ?? remaining;
    }

    const [done] = await tx
      .update(withdrawals)
      .set({ outcome, resolutionNote: note, refundCents, resolvedBy: actor, resolvedAt: new Date() })
      .where(and(eq(withdrawals.id, id), isNull(withdrawals.resolvedAt)))
      .returning({ orderId: withdrawals.orderId, reference: withdrawals.reference });
    if (!done) return { ok: false, message: 'Η δήλωση έχει ήδη διεκπεραιωθεί.' };
    const amountText = refundCents !== null ? `, ${formatPrice(refundCents)}` : '';
    if (done.orderId !== null) {
      await tx.insert(orderEvents).values({ orderId: done.orderId, type: 'withdrawal', message: `Η δήλωση υπαναχώρησης ${done.reference} χειρίστηκε: ${OUTCOME_LABELS[outcome]}${amountText}${note ? ` (${note})` : ''}.`, actor });
      await releaseHoldIfResolved(done.orderId, tx);
    }

    if (!isRefund) return { ok: true, refundMail: 'none' };
    if (!refund.notify) return { ok: true, refundMail: 'not_asked' };
    if (outcome === 'refunded_full' && order) {
      const claimed = await tx
        .update(orders)
        .set({ refundNotifiedAt: new Date() })
        .where(and(eq(orders.id, order.id), isNull(orders.refundNotifiedAt)))
        .returning({ id: orders.id });
      if (claimed.length === 0) {
        await tx.insert(orderEvents).values({ orderId: order.id, type: 'email', message: `Δεν στάλθηκε δεύτερο e-mail επιστροφής για τη δήλωση ${done.reference}: ο πελάτης έχει ήδη ενημερωθεί για την επιστροφή όλων των χρημάτων.`, actor });
        return { ok: true, refundMail: 'already_notified' };
      }
    }
    await tx.insert(withdrawalMails).values({ withdrawalId: id, kind: 'refund_notice', toEmail: order ? order.email : w.email });
    return { ok: true, refundMail: 'queued' };
  });
}

/** Ties an unmatched declaration to an order the owner identified. An unresolved one puts the order on hold like a matched one. */
export async function attachWithdrawal(id: number, orderNumber: string, actor: string): Promise<{ ok: boolean; message: string }> {
  const number = normalizeOrderNumber(orderNumber.trim());
  return db.transaction(async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.number, number));
    if (!order) return { ok: false, message: `Δεν βρέθηκε παραγγελία ${number}.` };
    const [attached] = await tx
      .update(withdrawals)
      .set({ orderId: order.id })
      .where(and(eq(withdrawals.id, id), isNull(withdrawals.orderId)))
      .returning({ reference: withdrawals.reference, resolvedAt: withdrawals.resolvedAt });
    if (!attached) return { ok: false, message: 'Η δήλωση έχει ήδη αντιστοιχιστεί σε παραγγελία.' };
    await tx.insert(orderEvents).values({ orderId: order.id, type: 'withdrawal', message: `Η δήλωση υπαναχώρησης ${attached.reference} αντιστοιχίστηκε σε αυτή την παραγγελία από τη διαχείριση.`, actor });
    if (attached.resolvedAt === null) await setHoldIfOpen(order.id, tx);
    return { ok: true, message: `Η δήλωση ${attached.reference} αντιστοιχίστηκε στην ${order.number}.` };
  });
}

/** Undoes a wrong attachment (a mistyped number): the declaration is unmatched again and the order's hold lifts if nothing else holds it. */
export async function detachWithdrawal(id: number, actor: string): Promise<{ ok: boolean; message: string }> {
  return db.transaction(async (tx) => {
    const [w] = await tx.select().from(withdrawals).where(eq(withdrawals.id, id));
    if (!w || w.orderId === null) return { ok: false, message: 'Η δήλωση δεν είναι αντιστοιχισμένη σε παραγγελία.' };
    // a declaration the buyer made from the order's link or account is proof, not a guess: it stays
    if (w.verification === 'token' || w.verification === 'account') return { ok: false, message: 'Η δήλωση έγινε από τον σύνδεσμο ή τον λογαριασμό της παραγγελίας και δεν αποσυνδέεται.' };
    await tx.update(withdrawals).set({ orderId: null, verification: 'none' }).where(eq(withdrawals.id, id));
    await tx.insert(orderEvents).values({ orderId: w.orderId, type: 'withdrawal', message: `Η δήλωση υπαναχώρησης ${w.reference} αποσυνδέθηκε από αυτή την παραγγελία (λάθος αντιστοίχιση).`, actor });
    await releaseHoldIfResolved(w.orderId, tx);
    return { ok: true, message: `Η δήλωση ${w.reference} αποσυνδέθηκε.` };
  });
}

// ─── The 14 days ─────────────────────────────────────────────────────────────
/** Orthodox Easter Sunday (Meeus' Julian algorithm, +13 days to the Gregorian calendar: valid 1900–2099), as UTC midnight. */
function orthodoxEaster(year: number): Date {
  const a = year % 4;
  const b = year % 7;
  const c = year % 19;
  const d = (19 * c + 15) % 30;
  const e = (2 * a + 4 * b - d + 34) % 7;
  const month = Math.floor((d + e + 114) / 31);
  const day = ((d + e + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day + 13));
}

const ymd = (d: Date) => d.toISOString().slice(0, 10);

/** Saturday, Sunday or a nationwide Greek public holiday (fixed dates, and Clean Monday, Good Friday, Easter Monday, Whit Monday). */
export function isGreekNonWorkingDay(isoDay: string): boolean {
  const [y, m, d] = isoDay.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  const weekday = date.getUTCDay();
  if (weekday === 0 || weekday === 6) return true;
  if (['01-01', '01-06', '03-25', '05-01', '08-15', '10-28', '12-25', '12-26'].includes(isoDay.slice(5))) return true;
  const easter = orthodoxEaster(y).getTime();
  const DAY = 86_400_000;
  return [-48, -2, 1, 50].some((offset) => ymd(new Date(easter + offset * DAY)) === isoDay);
}

/**
 * End of the withdrawal period: the last moment of the 14th calendar day after receipt, Athens time, moved to the end of the
 * next working day when that day is a Saturday, Sunday or public holiday (Regulation 1182/71 Art. 3(4), which recital 41 of
 * Directive 2011/83/EU applies to this period). Null when receipt is not known. Information for the owner, never a refusal.
 */
export function withdrawalDeadline(receivedAt: Date | null): Date | null {
  if (!receivedAt) return null;
  let end = athensEndOfDayAfter(receivedAt, WITHDRAWAL_WINDOW_DAYS);
  for (let i = 0; i < 10 && isGreekNonWorkingDay(formatAthensDate(end)); i++) end = athensEndOfDayAfter(end, 1);
  return end;
}

export type WindowStatus = 'inside' | 'outside' | 'before_receipt' | 'unknown';
export const WINDOW_LABELS: Record<WindowStatus, string> = {
  inside: 'εντός 14 ημερών',
  outside: 'εκτός 14 ημερών',
  before_receipt: 'πριν από την παραλαβή',
  unknown: 'άγνωστο: δεν έχει καταχωρηθεί παραλαβή',
};

/**
 * Whether a declaration came within the period. Information for the owner, never a reason to refuse: an order that is not yet
 * received can always be withdrawn from; a completed or cancelled one without a receipt date is «unknown», not «late».
 */
export function windowStatus(submittedAt: Date, order: Pick<Order, 'receivedAt' | 'status'> | null | undefined): WindowStatus {
  if (!order) return 'unknown';
  const deadline = withdrawalDeadline(order.receivedAt);
  if (deadline) return submittedAt.getTime() <= deadline.getTime() ? 'inside' : 'outside';
  return CLOSED.includes(order.status) ? 'unknown' : 'before_receipt';
}

// ─── Visibility ──────────────────────────────────────────────────────────────
/** A real (not demo) order exists. Deliberately NOT tied to COMMERCE_ENABLED: buyers keep their way out when checkout is shut. */
export async function hasRealOrders(): Promise<boolean> {
  const [real] = await db.select({ id: orders.id }).from(orders).where(eq(orders.isTest, false)).limit(1);
  return Boolean(real);
}

/** The footer's withdrawal link: whenever this visitor can order, and from the first real order on for everyone, whatever the switches say. */
export async function withdrawalLinkVisible(canOrder: boolean): Promise<boolean> {
  return canOrder || (await hasRealOrders());
}

export async function openWithdrawalCount(): Promise<number> {
  const [row] = await db.select({ n: count() }).from(withdrawals).where(isNull(withdrawals.resolvedAt));
  return row?.n ?? 0;
}

/** The declarations of some orders, oldest first (admin order page, buyer's order page). */
export async function withdrawalsOfOrders(orderIds: number[]) {
  if (orderIds.length === 0) return [];
  return db.select().from(withdrawals).where(inArray(withdrawals.orderId, orderIds)).orderBy(withdrawals.id);
}
