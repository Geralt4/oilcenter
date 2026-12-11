'use server';

import { z } from 'zod';
import { formTooBig } from '@/lib/form-size';
import { saveEnquiry } from '@/lib/enquiries';
import type { FormChallenge } from '@/lib/pow';
import { clientIp, ipKey, rateLimit } from '@/lib/rate-limit';
import { consumeFormNonce, detectEnquirySpam, EXPIRED_FORM_MESSAGE, hasPersonNameLetters, logBlockedSpam, verifyFormGuard } from '@/lib/spam-guard';

const Schema = z.object({
  name: z.string().trim().min(2, 'Συμπληρώστε το όνομά σας').max(120).refine(hasPersonNameLetters, 'Συμπληρώστε το όνομά σας με γράμματα'),
  email: z.string().trim().toLowerCase().email('Μη έγκυρο e-mail').max(160),
  phone: z.string().trim().max(30).optional(),
  subject: z.string().trim().max(160).optional(),
  message: z.string().trim().min(10, 'Γράψτε μας λίγα περισσότερα').max(4000),
});

export type ContactState = { ok: boolean; message: string; fieldErrors?: Record<string, string>; challenge?: FormChallenge } | null;

export async function sendContactMessage(_prev: ContactState, formData: FormData): Promise<ContactState> {
  // A mistake is not a message: attempts get a loose budget here, and only a message that is about to be stored
  // counts against the strict one below — four typos used to lock a visitor out with nothing sent.
  const ip = ipKey(await clientIp());
  const tooMany = { ok: false, message: 'Λάβαμε ήδη αρκετά μηνύματα από εσάς. Δοκιμάστε ξανά αργότερα ή καλέστε μας.' };
  const thanks = 'Ευχαριστούμε! Λάβαμε το μήνυμά σας και θα επικοινωνήσουμε σύντομα μαζί σας.';
  if (!(await rateLimit(`contact-try:${ip}`, 20, 15 * 60 * 1000)).ok) return tooMany;
  if (formTooBig(formData)) return { ok: false, message: 'Το μήνυμα είναι ασυνήθιστα μεγάλο.' };

  const guard = await verifyFormGuard('contact', formData);
  if (guard.status === 'expired') return { ok: false, message: EXPIRED_FORM_MESSAGE, challenge: guard.freshChallenge };
  if (guard.status === 'spam') {
    logBlockedSpam('contact', guard.reason);
    return { ok: true, message: thanks };
  }

  const parsed = Schema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) fieldErrors[String(issue.path[0])] ??= issue.message;
    return { ok: false, message: 'Ελέγξτε τα σημειωμένα πεδία.', fieldErrors };
  }

  const data = parsed.data;
  const spam = detectEnquirySpam({ subject: data.subject, message: data.message });
  if (spam) {
    await consumeFormNonce(guard.nonce);
    logBlockedSpam('contact', spam);
    return { ok: true, message: thanks };
  }

  if (!(await rateLimit(`contact:${ip}`, 4, 15 * 60 * 1000)).ok) return tooMany;
  if (!(await rateLimit(`contact-email:${data.email}`, 4, 60 * 60 * 1000)).ok) return tooMany;
  if (!(await consumeFormNonce(guard.nonce))) {
    logBlockedSpam('contact', 'replay');
    return { ok: true, message: thanks };
  }

  await saveEnquiry({ kind: 'contact', ...data });
  return { ok: true, message: thanks };
}
