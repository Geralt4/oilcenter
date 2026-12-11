'use server';

import { z } from 'zod';
import { db } from '@/lib/db';
import { ordersOpen } from '@/lib/commerce-flag';
import { launchSignups } from '@/lib/db/schema';
import { formTooBig } from '@/lib/form-size';
import type { FormChallenge } from '@/lib/pow';
import { clientIp, ipKey, rateLimit } from '@/lib/rate-limit';
import { getSettings } from '@/lib/settings.server';
import { consumeFormNonce, EXPIRED_FORM_MESSAGE, logBlockedSpam, verifyFormGuard } from '@/lib/spam-guard';
import { recordSignup } from '@/lib/stats';

const Schema = z.object({
  email: z.string().trim().toLowerCase().email('Γράψτε ένα έγκυρο e-mail').max(160),
  consent: z.literal('on', { message: 'Χρειαζόμαστε τη συγκατάθεσή σας για να σας γράψουμε.' }),
});

export type SignupState = { ok: boolean; message: string; challenge?: FormChallenge } | null;

/** "Tell me when online orders open" — only while ordering is closed and the owner has the sign-up switched on. */
export async function signupForLaunch(_prev: SignupState, formData: FormData): Promise<SignupState> {
  const ip = ipKey(await clientIp());
  const tooMany = { ok: false, message: 'Πολλές προσπάθειες. Δοκιμάστε ξανά σε λίγο.' };
  const thanks = 'Ευχαριστούμε! Θα σας στείλουμε ένα e-mail μόλις ανοίξουν οι online παραγγελίες.';
  if (!(await rateLimit(`launch-signup-try:${ip}`, 20, 15 * 60 * 1000)).ok) return tooMany;
  if (formTooBig(formData, 32)) return { ok: false, message: 'Η εγγραφή δεν είναι διαθέσιμη αυτή τη στιγμή.' };

  const { storefront } = await getSettings();
  if (ordersOpen(storefront) || !storefront.launchSignup) return { ok: false, message: 'Η εγγραφή δεν είναι διαθέσιμη αυτή τη στιγμή.' };

  const guard = await verifyFormGuard('launch-signup', formData);
  if (guard.status === 'expired') return { ok: false, message: EXPIRED_FORM_MESSAGE, challenge: guard.freshChallenge };
  if (guard.status === 'spam') {
    logBlockedSpam('launch-signup', guard.reason);
    return { ok: true, message: thanks };
  }

  const parsed = Schema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, message: issue?.message ?? 'Ελέγξτε το e-mail σας.' };
  }

  if (!(await rateLimit(`launch-signup:${ip}`, 5, 15 * 60 * 1000)).ok) return tooMany;
  if (!(await consumeFormNonce(guard.nonce))) {
    logBlockedSpam('launch-signup', 'replay');
    return { ok: true, message: thanks };
  }

  const inserted = await db.insert(launchSignups).values({ email: parsed.data.email }).onConflictDoNothing().returning({ id: launchSignups.id });
  if (inserted.length) await recordSignup();
  // same answer whether or not the address was already on the list: the form must not reveal who has signed up
  return { ok: true, message: thanks };
}
