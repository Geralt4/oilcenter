'use server';

import { redirect } from 'next/navigation';
import { after } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { accountsAvailable } from '@/lib/catalogue-mode';
import { db } from '@/lib/db';
import { orders } from '@/lib/db/schema';
import { orderLinkMail, sendMail } from '@/lib/email';
import { addOrderEvent } from '@/lib/orders';
import { clientIp, rateLimit } from '@/lib/rate-limit';
import { getSettings } from '@/lib/settings.server';

/**
 * Public order look-up (/order-status). Order numbers are sequential and access tokens never expire, so we never
 * redirect straight to /order/<number>?t=<token>: instead, a matching look-up e-mails the link to order.email after
 * the reply, and both found and non-matching look-ups land on the same confirmation message.
 */
export async function lookupOrder(formData: FormData): Promise<never> {
  // The page redirects in catalogue mode, but a direct action call must be refused here too.
  if (!(await accountsAvailable())) redirect('/');
  const number = String(formData.get('number') ?? '').trim().toUpperCase().replace(/\s/g, '');
  const email = String(formData.get('email') ?? '').trim().toLowerCase();

  const ipLimited = await rateLimit(`lookup:${await clientIp()}`, 8, 10 * 60 * 1000);
  if (!ipLimited.ok) redirect('/order-status?error=rate');

  // Per-e-mail cap runs before the DB lookup so hitting it reveals nothing about whether an order exists,
  // and one mailbox cannot be probed or flooded across multiple IP addresses.
  if (email) {
    const emailLimited = await rateLimit(`lookup:email:${email}`, 3, 60 * 60 * 1000);
    if (!emailLimited.ok) redirect('/order-status?error=rate');
  }

  const [order] =
    number && email
      ? await db
          .select({ id: orders.id, number: orders.number, accessToken: orders.accessToken, email: orders.email, firstName: orders.firstName })
          .from(orders)
          .where(and(eq(orders.number, number), eq(orders.email, email)))
      : [];

  if (order) {
    // Sent after the redirect so mail-server latency cannot make a matching look-up slower than a miss.
    after(async () => {
      try {
        const settings = await getSettings();
        const sent = await sendMail(orderLinkMail(order, settings));
        await addOrderEvent(
          order.id,
          'email',
          sent
            ? `Στάλθηκε ο σύνδεσμος της παραγγελίας στο ${order.email} (αναζήτηση από τη σελίδα «Η παραγγελία μου»).`
            : `ΑΠΟΤΥΧΙΑ αποστολής του συνδέσμου της παραγγελίας στο ${order.email}.`,
        );
      } catch (err) {
        // Never include order.email or order.accessToken in logs.
        console.error(`[order-status] link mail task failed for order ${order.number}`, err instanceof Error ? err.message : 'unknown error');
      }
    });
  }

  redirect('/order-status?sent=1');
}
