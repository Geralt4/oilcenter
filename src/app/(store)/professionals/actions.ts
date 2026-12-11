'use server';

import { z } from 'zod';
import { formTooBig } from '@/lib/form-size';
import { looksLikePhone, saveEnquiry } from '@/lib/enquiries';
import type { FormChallenge } from '@/lib/pow';
import { BUSINESS_TYPES, type BusinessType } from '@/lib/quote';
import { isValidAfm } from '@/lib/utils';
import { clientIp, ipKey, rateLimit } from '@/lib/rate-limit';
import { getSettings } from '@/lib/settings.server';
import { consumeFormNonce, detectEnquirySpam, EXPIRED_FORM_MESSAGE, GUARD_FIELD_NAMES, hasPersonNameLetters, logBlockedSpam, verifyFormGuard } from '@/lib/spam-guard';

const keys = <T extends Record<string, string>>(o: T) => Object.keys(o) as [keyof T & string, ...(keyof T & string)[]];

const Schema = z.object({
  business: z.string().trim().min(2, 'Συμπληρώστε την επωνυμία').max(160),
  type: z.enum(keys(BUSINESS_TYPES)).catch('garage'),
  afm: z.string().trim().max(14).refine((v) => v === '' || isValidAfm(v), 'Το ΑΦΜ δεν είναι έγκυρο — ελέγξτε τα ψηφία ή αφήστε το κενό').optional(),
  name: z.string().trim().min(2, 'Συμπληρώστε το όνομά σας').max(120).refine(hasPersonNameLetters, 'Συμπληρώστε το όνομά σας με γράμματα'),
  phone: z.string().trim().max(30).refine(looksLikePhone, 'Συμπληρώστε ένα τηλέφωνο επικοινωνίας'),
  email: z.string().trim().toLowerCase().email('Συμπληρώστε ένα e-mail για να σας στείλουμε την προσφορά').max(160),
  message: z.string().trim().min(10, 'Γράψτε μας τι χρειάζεστε: προϊόντα, συσκευασίες, ποσότητες').max(4000),
});

/** `values`: what was typed, sent back with the errors so the form can show it again (React resets a form after its action) */
export type QuoteState = { ok: boolean; message: string; fieldErrors?: Record<string, string>; values?: Record<string, string>; challenge?: FormChallenge } | null;

export async function sendQuoteRequest(_prev: QuoteState, formData: FormData): Promise<QuoteState> {
  // the page can be switched off (Admin → Ρυθμίσεις): its action goes with it
  if (!(await getSettings()).storefront.b2bPage) return { ok: false, message: 'Η φόρμα δεν είναι διαθέσιμη. Καλέστε μας.' };

  // A mistake is not a message: attempts get a loose budget here, and only a message that is about to be stored
  // counts against the strict one below — four typos used to lock a visitor out with nothing sent.
  const ip = ipKey(await clientIp());
  const tooMany = { ok: false, message: 'Λάβαμε ήδη αρκετά μηνύματα από εσάς. Δοκιμάστε ξανά αργότερα ή καλέστε μας.' };
  const thanks = 'Ευχαριστούμε! Λάβαμε το αίτημά σας και θα επικοινωνήσουμε μαζί σας με προσφορά.';
  if (!(await rateLimit(`quote-try:${ip}`, 20, 15 * 60 * 1000)).ok) return tooMany;
  if (formTooBig(formData)) return { ok: false, message: 'Το αίτημα είναι ασυνήθιστα μεγάλο.' };

  const guard = await verifyFormGuard('quote', formData);
  if (guard.status === 'expired') return { ok: false, message: EXPIRED_FORM_MESSAGE, challenge: guard.freshChallenge };
  if (guard.status === 'spam') {
    logBlockedSpam('quote', guard.reason);
    return { ok: true, message: thanks };
  }

  const parsed = Schema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) fieldErrors[String(issue.path[0])] ??= issue.message;
    const values = Object.fromEntries([...formData].flatMap(([k, v]) => (typeof v === 'string' && !k.startsWith('$') && !GUARD_FIELD_NAMES.has(k) ? [[k, v.slice(0, 4000)]] : [])));
    return { ok: false, message: 'Ελέγξτε τα σημειωμένα πεδία.', fieldErrors, values };
  }

  const d = parsed.data;
  const spam = detectEnquirySpam({ subject: d.business, message: d.message });
  if (spam) {
    await consumeFormNonce(guard.nonce);
    logBlockedSpam('quote', spam);
    return { ok: true, message: thanks };
  }

  if (!(await rateLimit(`quote:${ip}`, 4, 15 * 60 * 1000)).ok) return tooMany;
  if (!(await rateLimit(`quote-email:${d.email}`, 4, 60 * 60 * 1000)).ok) return tooMany;
  if (!(await consumeFormNonce(guard.nonce))) {
    logBlockedSpam('quote', 'replay');
    return { ok: true, message: thanks };
  }

  await saveEnquiry({
    kind: 'quote',
    name: d.name,
    phone: d.phone,
    email: d.email,
    subject: d.business,
    message: d.message,
    details: [
      ['Επιχείρηση', d.business],
      ['Δραστηριότητα', BUSINESS_TYPES[d.type as BusinessType]],
      ['ΑΦΜ', d.afm],
    ],
  });
  return { ok: true, message: thanks };
}
