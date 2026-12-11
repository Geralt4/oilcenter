import { and, eq, isNull } from 'drizzle-orm';
import { db } from '@/lib/db';
import { orders } from '@/lib/db/schema';
import { refundMail, sendMail } from '@/lib/email';
import { addOrderEvent, getOrderByNumber } from '@/lib/orders';
import { getSettings } from '@/lib/settings.server';
import { formatPrice } from '@/lib/utils';
import { partialRefundsCents } from '@/lib/withdrawals';

/*
 * The refund mail of the ORDER PAGE: the owner marked the payment «Επιστροφή χρημάτων» with «Ενημέρωση του πελάτη» ticked.
 * Sent right away, like the status mail of the same form; the order history says whether it went out.
 *
 * One mail per full refund: orders.refundNotifiedAt is claimed with one conditional UPDATE before sending, the same claim a
 * declaration resolved as «Επιστράφηκαν όλα τα χρήματα» makes (lib/withdrawals.ts). Whichever comes first mails the buyer; the
 * other writes why it did not. A failed send gives the claim back, so a later declaration can still tell the buyer.
 */
export async function sendOrderRefundMail(orderId: number, actor: string, opts: { cancelled?: boolean } = {}): Promise<boolean> {
  const claimed = await db
    .update(orders)
    .set({ refundNotifiedAt: new Date() })
    .where(and(eq(orders.id, orderId), isNull(orders.refundNotifiedAt)))
    .returning({ number: orders.number });
  if (claimed.length === 0) {
    await addOrderEvent(orderId, 'email', 'Δεν στάλθηκε δεύτερο e-mail επιστροφής: ο πελάτης έχει ήδη ενημερωθεί για την επιστροφή όλων των χρημάτων (από τη δήλωση υπαναχώρησης).', actor);
    return false;
  }

  let sent = false;
  let amountCents = 0;
  let to = '';
  try {
    const [full, settings, earlierCents] = await Promise.all([getOrderByNumber(claimed[0].number), getSettings(), partialRefundsCents(orderId)]);
    if (full) {
      to = full.email;
      amountCents = Math.max(full.totalCents - earlierCents, 0);
      sent = await sendMail(
        refundMail({ to: full.email, name: full.firstName, orderNumber: full.number, full: true, amountCents, earlierCents, paymentMethod: full.paymentMethod, cancelled: opts.cancelled }, settings),
      );
    }
  } catch (err) {
    console.error('[refund-mail] could not send', err instanceof Error ? err.message : err);
  }

  if (sent) {
    await addOrderEvent(orderId, 'email', `Στάλθηκε ενημέρωση επιστροφής χρημάτων (${formatPrice(amountCents)}) στο ${to}.`, actor);
    return true;
  }
  await db.update(orders).set({ refundNotifiedAt: null }).where(eq(orders.id, orderId));
  await addOrderEvent(orderId, 'email', 'ΑΠΟΤΥΧΙΑ αποστολής e-mail επιστροφής χρημάτων στον πελάτη.', actor);
  return false;
}
