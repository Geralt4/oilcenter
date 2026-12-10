'use server';

import { after } from 'next/server';
import { getCustomer } from '@/lib/auth/session';
import { clientIp, rateLimit } from '@/lib/rate-limit';
import { formatDateTimeSeconds } from '@/lib/utils';
import { deliverPendingWithdrawalMail } from '@/lib/withdrawal-mail';
import { findBySubmissionKey, recordWithdrawal, reviewKeyOf, signReview, verifyReview, WithdrawalInputSchema, type WithdrawalSource } from '@/lib/withdrawals';

/*
 * The two steps of the withdrawal function (lib/withdrawals.ts). Neither looks at COMMERCE_ENABLED or the «online
 * παραγγελίες» box: a closed checkout must not close the way out of a purchase. Nothing here pretends success: there is no
 * honeypot (autofill fills hidden fields, and a real buyer would think a legal declaration went through when it did not).
 */

export type WithdrawalFields = { fullName: string; email: string; orderNumber: string; purchaseDescription: string; note: string };

export type ReviewResult =
  | { ok: true; token: string; summary: WithdrawalFields }
  | { ok: false; message: string; fieldErrors?: Partial<Record<keyof WithdrawalFields, string>>; limited?: boolean };

export type ConfirmResult =
  | { ok: true; reference: string; submittedAt: string }
  | { ok: false; message: string; expired?: boolean; limited?: boolean };

const FIELD_NAMES: Array<keyof WithdrawalFields> = ['fullName', 'email', 'orderNumber', 'purchaseDescription', 'note'];

/** One IPv6 visitor owns a whole /64: count the prefix, or rotating inside it would reset the limit. */
function ipKey(ip: string): string {
  if (!ip.includes(':')) return ip;
  const full = ip.split('%')[0];
  const [head, tail = ''] = full.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = full.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return `${groups.slice(0, 4).map((g) => g.toLowerCase().replace(/^0+(?=.)/, '')).join(':')}::/64`;
}

const LIMITED = 'Η δήλωσή σας ΔΕΝ καταχωρήθηκε ακόμη: δοκιμάστε ξανά αργότερα ή στείλτε μας την ίδια δήλωση με e-mail ή τηλεφωνικά.';

/** Step 1: check the statement and sign exactly what will be shown for review. Nothing is stored yet. */
export async function reviewWithdrawal(input: { fields: WithdrawalFields; source: WithdrawalSource; token: string | null }): Promise<ReviewResult> {
  const raw = input?.fields ?? ({} as WithdrawalFields);
  const fields = Object.fromEntries(FIELD_NAMES.map((n) => [n, typeof raw[n] === 'string' ? raw[n] : ''])) as WithdrawalFields;
  if (JSON.stringify(fields).length > 8_000) return { ok: false, message: 'Τα στοιχεία είναι ασυνήθιστα μεγάλα. Συντομέψτε το σχόλιο.' };
  // a loose budget: checking a form stores nothing, it only stops a script from using the page as a signing service
  if (!(await rateLimit(`withdraw-review:${ipKey(await clientIp())}`, 40, 10 * 60 * 1000)).ok) {
    return { ok: false, limited: true, message: 'Πολλές προσπάθειες από αυτή τη σύνδεση. Τα στοιχεία σας έμειναν συμπληρωμένα: δοκιμάστε ξανά σε λίγα λεπτά ή στείλτε μας τη δήλωση με e-mail ή τηλεφωνικά.' };
  }
  const parsed = WithdrawalInputSchema.safeParse(fields);
  if (!parsed.success) {
    const fieldErrors: Partial<Record<keyof WithdrawalFields, string>> = {};
    for (const issue of parsed.error.issues) fieldErrors[String(issue.path[0]) as keyof WithdrawalFields] ??= issue.message;
    return { ok: false, message: 'Ελέγξτε τα σημειωμένα πεδία.', fieldErrors };
  }
  const source: WithdrawalSource = input?.source === 'order_page' ? 'order_page' : 'public_form';
  const token = source === 'order_page' && typeof input?.token === 'string' && input.token.length > 10 && input.token.length < 200 ? input.token : null;
  return { ok: true, token: signReview({ ...parsed.data, source, token }), summary: parsed.data };
}

/** Step 2: store the reviewed statement. A replay of the same confirmation returns the first record, whatever the limits. */
export async function confirmWithdrawal(reviewToken: string): Promise<ConfirmResult> {
  const done = (r: { reference: string; submittedAt: Date }): ConfirmResult => ({ ok: true, reference: r.reference, submittedAt: formatDateTimeSeconds(r.submittedAt) });

  const key = reviewKeyOf(reviewToken);
  if (key) {
    const earlier = await findBySubmissionKey(key);
    if (earlier) return done(earlier);
  }
  const check = verifyReview(reviewToken);
  if (!check.ok) {
    return check.reason === 'expired'
      ? { ok: false, expired: true, message: 'Η σελίδα έμεινε ανοιχτή πολύ ώρα. Τα στοιχεία σας είναι συμπληρωμένα: πατήστε «Συνέχεια» και επιβεβαιώστε ξανά.' }
      : { ok: false, message: 'Η δήλωση δεν μπόρεσε να διαβαστεί. Συμπληρώστε τη φόρμα ξανά.' };
  }
  // Every confirmation sends a receipt to the address typed: limits per connection, per address and for the whole site keep the
  // form from being used to mail strangers. A refusal never pretends success and names the other ways to declare.
  if (!(await rateLimit(`withdraw:${ipKey(await clientIp())}`, 10, 10 * 60 * 1000)).ok) {
    return { ok: false, limited: true, message: `Λάβαμε πολλές δηλώσεις από αυτή τη σύνδεση. ${LIMITED}` };
  }
  if (!(await rateLimit(`withdraw-to:${check.draft.email}`, 5, 24 * 60 * 60 * 1000)).ok) {
    return { ok: false, limited: true, message: `Λάβαμε ήδη πολλές δηλώσεις με αυτό το e-mail σήμερα. ${LIMITED}` };
  }
  if (!(await rateLimit('withdraw-all', 120, 60 * 60 * 1000)).ok) {
    console.error('[withdraw] site-wide limit reached: 120 declarations in an hour');
    return { ok: false, limited: true, message: `Η φόρμα δέχεται προσωρινά πάρα πολλές δηλώσεις. ${LIMITED}` };
  }
  const customer = await getCustomer();
  const recorded = await recordWithdrawal(check.key, check.draft, customer?.id ?? null);
  // the reply goes back at once; the receipt and the notices follow (and the 5-minute sweep retries any that fail)
  if (!recorded.replay) after(() => deliverPendingWithdrawalMail({ withdrawalId: recorded.id }));
  return done(recorded);
}
