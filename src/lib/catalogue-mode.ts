import { redirect } from 'next/navigation';
import { eq } from 'drizzle-orm';
import { commerceEnabled } from '@/lib/commerce-flag';
import { getAdmin } from '@/lib/auth/session';
import { db } from '@/lib/db';
import { orders } from '@/lib/db/schema';
import { getSettings } from '@/lib/settings.server';

/*
 * Catalogue mode: while Admin → Ρυθμίσεις → «online παραγγελίες» is off, the site is the shop's website — products,
 * prices, how to reach us — and everything that belongs to buying online is hidden, not merely disabled: cart,
 * checkout, accounts, order look-up and every «παραγγείλετε online» sentence.
 * The exception since 07.12.2026: «Αποστολές & πληρωμές» and «Επιστροφές & υπαναχώρηση» stay public, because the card
 * provider wants a shop's delivery and returns policy readable before it opens. Each starts by saying that online
 * orders are not open yet (OrdersNotOpenNotice in components/store/legal-shell.tsx).
 * The logged-in owner is the exception: he still gets the whole shop, to place test orders before opening.
 * Server-only (reads the session cookie); client components use `useStoreConfig().canOrder`, which is the same answer.
 *
 * COMMERCE_ENABLED=false (see src/lib/commerce-flag.ts) overrides all of it: website only, for everyone.
 */

/** Can THIS visitor use the shop part of the site? */
export async function canOrderNow(): Promise<boolean> {
  // Checked first, so the deployment switch wins even when a valid admin session is present.
  if (!commerceEnabled()) return false;
  const [{ storefront }, admin] = await Promise.all([getSettings(), getAdmin()]);
  return storefront.ordersEnabled || admin !== null;
}

/** For pages that only exist while ordering is open: anyone else lands on the home page. */
export async function requireOrdering(): Promise<void> {
  if (!(await canOrderNow())) redirect('/');
}

/**
 * For the pages of people who have ALREADY bought — sign-in, account, order look-up. Before the shop has ever taken
 * a real order they are part of what catalogue mode hides; afterwards they stay reachable by their address even if
 * the owner closes ordering for a while (holidays, stock-taking), so nobody is locked out of an order in progress.
 */
export async function requireOrderingOrHistory(): Promise<void> {
  if (!(await accountsAvailable())) redirect('/');
}

/** The same answer for server actions, which reply with a message instead of redirecting. */
export async function accountsAvailable(): Promise<boolean> {
  if (await canOrderNow()) return true;
  // The history escape hatch only exists once real orders do — and never when commerce is switched off.
  if (!commerceEnabled()) return false;
  const [real] = await db.select({ id: orders.id }).from(orders).where(eq(orders.isTest, false)).limit(1);
  return Boolean(real);
}
