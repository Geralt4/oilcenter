import { and, count, eq, gte, isNotNull, isNull, lt, lte, or } from 'drizzle-orm';
import { db } from '@/lib/db';
import { orderEvents, orders, withdrawalMails, withdrawals, type WithdrawalMailKind } from '@/lib/db/schema';
import { refundMail, sendMailDetailed, withdrawalOwnerNoticeMail, withdrawalReceiptMail, withdrawalShopNoticeMail } from '@/lib/email';
import { getOrderByNumber } from '@/lib/orders';
import { getSettings } from '@/lib/settings.server';
import { partialRefundsCents, receiptMayShowOrder, VERIFICATION_LABELS } from '@/lib/withdrawals';

/*
 * The sending half of the withdrawal mails (rows are written by recordWithdrawal in lib/withdrawals.ts, in the same
 * transaction as the declaration). Kept apart from the payment-mail queue (payments/mail-delivery.ts) on purpose: that
 * sender treats a row without an order as done and anything it does not know as a payment alert, and an older build after a
 * rollback runs that sender. Here every row is built from its declaration, and nothing is ever marked sent without a send.
 *
 * Same rules otherwise: one conditional UPDATE claims a row (the immediate send after the reply, the sweep and the admin's
 * «Αποστολή ξανά» cannot send it twice); 1, 5, 15, 60 minutes then hourly between attempts; given up at the 27th failure.
 * Unlike payment mail, the admin shows a withdrawal mail as failing from its FIRST failed attempt: the receipt is owed
 * «without undue delay».
 */

const MAX_ATTEMPTS = 27;
const CLAIM_TTL_MS = 10 * 60 * 1000;
const BACKOFF_MINUTES = [1, 5, 15, 60];
const retryDelayMs = (attempts: number) => (BACKOFF_MINUTES[attempts - 1] ?? 60) * 60 * 1000;

export const WITHDRAWAL_MAIL_LABELS: Record<WithdrawalMailKind, string> = {
  receipt: 'απόδειξη προς τον πελάτη',
  shop_notice: 'ειδοποίηση προς το κατάστημα',
  owner_notice: 'ειδοποίηση στο e-mail της παραγγελίας',
  refund_notice: 'ενημέρωση επιστροφής χρημάτων προς τον πελάτη',
};

type Row = typeof withdrawalMails.$inferSelect;

async function buildMail(row: Row) {
  const [w] = await db.select().from(withdrawals).where(eq(withdrawals.id, row.withdrawalId));
  if (!w) return null;
  const settings = await getSettings();
  const [orderRow] = w.orderId !== null ? await db.select({ number: orders.number }).from(orders).where(eq(orders.id, w.orderId)) : [];
  const order = orderRow ? ((await getOrderByNumber(orderRow.number)) ?? null) : null;
  if (row.kind === 'receipt') return withdrawalReceiptMail({ ...w, email: row.toEmail ?? w.email }, order, receiptMayShowOrder(w, order), settings);
  if (row.kind === 'shop_notice') return withdrawalShopNoticeMail(w, order, VERIFICATION_LABELS[w.verification], settings);
  if (row.kind === 'refund_notice') {
    // to the address fixed when the declaration was resolved: the order's, or the typed one when there is no order
    if (w.outcome !== 'refunded_full' && w.outcome !== 'refunded_partial') return null;
    const full = w.outcome === 'refunded_full';
    // a full refund after partial ones: the earlier part is named (this declaration is not partial, so it is not counted twice)
    const earlierCents = full && order ? await partialRefundsCents(order.id) : 0;
    return refundMail(
      { to: row.toEmail ?? order?.email ?? w.email, name: order ? order.firstName : w.fullName, orderNumber: order?.number ?? null, full, amountCents: w.refundCents, earlierCents, paymentMethod: order?.paymentMethod ?? null, reference: w.reference },
      settings,
    );
  }
  // owner notice: to the address fixed when the row was written (the order's at that moment)
  if (!order) return null;
  return withdrawalOwnerNoticeMail(w, { ...order, email: row.toEmail ?? order.email }, settings);
}

async function deliverRow(id: number): Promise<boolean> {
  const now = new Date();
  const [row] = await db
    .update(withdrawalMails)
    .set({ claimedAt: now })
    .where(
      and(
        eq(withdrawalMails.id, id),
        isNull(withdrawalMails.sentAt),
        isNull(withdrawalMails.givenUpAt),
        or(isNull(withdrawalMails.nextAttemptAt), lte(withdrawalMails.nextAttemptAt, now)),
        or(isNull(withdrawalMails.claimedAt), lt(withdrawalMails.claimedAt, new Date(now.getTime() - CLAIM_TTL_MS))),
      ),
    )
    .returning();
  if (!row) return false;

  let result: { ok: boolean; error?: string };
  try {
    const mail = await buildMail(row);
    // nothing to build (the declaration lost its order before an owner notice went out): a failure the admin sees, never a silent «sent»
    result = mail ? await sendMailDetailed(mail) : { ok: false, error: 'the mail could not be built (no declaration or order)' };
  } catch (err) {
    result = { ok: false, error: (err instanceof Error ? err.message : String(err)).slice(0, 300) };
  }

  const [w] = await db.select({ orderId: withdrawals.orderId, reference: withdrawals.reference }).from(withdrawals).where(eq(withdrawals.id, row.withdrawalId));
  if (result.ok) {
    await db.update(withdrawalMails).set({ sentAt: new Date(), claimedAt: null, lastError: null }).where(eq(withdrawalMails.id, id));
    if (w?.orderId) await db.insert(orderEvents).values({ orderId: w.orderId, type: 'email', message: `Στάλθηκε ${WITHDRAWAL_MAIL_LABELS[row.kind]} για τη δήλωση υπαναχώρησης ${w.reference}.`, actor: 'system' });
    return true;
  }

  const attempts = row.attempts + 1;
  const final = attempts >= MAX_ATTEMPTS;
  await db
    .update(withdrawalMails)
    .set({ attempts, claimedAt: null, lastError: result.error ?? 'not sent (see the mail log)', givenUpAt: final ? new Date() : null, nextAttemptAt: final ? null : new Date(Date.now() + retryDelayMs(attempts)) })
    .where(eq(withdrawalMails.id, id));
  if (w?.orderId && (attempts === 1 || final)) {
    await db.insert(orderEvents).values({ orderId: w.orderId, type: 'email', message: `ΠΡΟΣΟΧΗ: δεν στάλθηκε η ${WITHDRAWAL_MAIL_LABELS[row.kind]} για τη δήλωση ${w.reference}. ${final ? 'Δεν θα ξαναδοκιμαστεί: πατήστε «Αποστολή ξανά».' : 'Θα ξαναδοκιμαστεί.'}`, actor: 'system' });
  }
  if (final) console.error(`[withdrawal-mail] giving up on mail ${row.id} (${row.kind}) after ${attempts} attempts`);
  return false;
}

/** Sends what is due (of one declaration, or all). Never throws; returns how many went out. Runs whatever COMMERCE_ENABLED says. */
export async function deliverPendingWithdrawalMail(filter: { withdrawalId?: number } = {}): Promise<number> {
  try {
    const now = new Date();
    const pending = await db
      .select({ id: withdrawalMails.id })
      .from(withdrawalMails)
      .where(
        and(
          isNull(withdrawalMails.sentAt),
          isNull(withdrawalMails.givenUpAt),
          or(isNull(withdrawalMails.nextAttemptAt), lte(withdrawalMails.nextAttemptAt, now)),
          or(isNull(withdrawalMails.claimedAt), lt(withdrawalMails.claimedAt, new Date(now.getTime() - CLAIM_TTL_MS))),
          filter.withdrawalId !== undefined ? eq(withdrawalMails.withdrawalId, filter.withdrawalId) : undefined,
        ),
      )
      .orderBy(withdrawalMails.id)
      .limit(50);
    let sent = 0;
    for (const p of pending) {
      // one row's database hiccup (SQLITE_BUSY after the send) must not stop the rest of the batch; its claim expires and it is retried
      try {
        if (await deliverRow(p.id)) sent++;
      } catch (err) {
        console.error(`[withdrawal-mail] mail ${p.id} failed`, err instanceof Error ? err.message : err);
      }
    }
    return sent;
  } catch (err) {
    console.error('[withdrawal-mail] delivery failed', err instanceof Error ? err.message : err);
    return 0;
  }
}

/**
 * «Αποστολή ξανά»: the unsent mails of a declaration are due again now (also the given-up ones, with a fresh count). A row a
 * sender is working on right now (claimed less than CLAIM_TTL_MS ago) is left to it. Returns what went out and what is still unsent.
 */
export async function resendWithdrawalMail(withdrawalId: number): Promise<{ sent: number; unsent: number }> {
  const staleClaim = new Date(Date.now() - CLAIM_TTL_MS);
  await db
    .update(withdrawalMails)
    .set({ givenUpAt: null, attempts: 0, nextAttemptAt: null, claimedAt: null })
    .where(and(eq(withdrawalMails.withdrawalId, withdrawalId), isNull(withdrawalMails.sentAt), or(isNull(withdrawalMails.claimedAt), lt(withdrawalMails.claimedAt, staleClaim))));
  const sent = await deliverPendingWithdrawalMail({ withdrawalId });
  const [left] = await db.select({ n: count() }).from(withdrawalMails).where(and(eq(withdrawalMails.withdrawalId, withdrawalId), isNull(withdrawalMails.sentAt)));
  return { sent, unsent: left?.n ?? 0 };
}

/** How far back the dashboard looks for failed withdrawal mails (like the payment mails): an old failure does not stay red forever. */
export const FAILING_WINDOW_DAYS = 30;
const failingWhere = () =>
  and(
    isNull(withdrawalMails.sentAt),
    or(gte(withdrawalMails.attempts, 1), isNotNull(withdrawalMails.givenUpAt)),
    gte(withdrawalMails.createdAt, new Date(Date.now() - FAILING_WINDOW_DAYS * 24 * 60 * 60 * 1000)),
  );

/** Withdrawal mails not sent after at least one try (or given up), from the last 30 days: shown at once on the dashboard and the list. */
export async function failingWithdrawalMailCount(): Promise<number> {
  const [row] = await db.select({ n: count() }).from(withdrawalMails).where(failingWhere());
  return row?.n ?? 0;
}

/** The declarations behind those failing mails (the «Δεν στάλθηκαν» view of the list, open or resolved). */
export async function withdrawalIdsWithFailingMail(): Promise<number[]> {
  const rows = await db.selectDistinct({ id: withdrawalMails.withdrawalId }).from(withdrawalMails).where(failingWhere());
  return rows.map((r) => r.id);
}
