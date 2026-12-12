'use server';

import { z } from 'zod';
import { formTooBig } from '@/lib/form-size';
import { getProductBySlug } from '@/lib/catalog';
import { looksLikePhone, saveEnquiry } from '@/lib/enquiries';
import { FUELS, NEEDS, VEHICLE_TYPES, type Fuel, type Need, type VehicleType } from '@/lib/oil-finder';
import type { FormChallenge } from '@/lib/pow';
import { clientIp, ipKey, rateLimit } from '@/lib/rate-limit';
import { consumeFormNonce, detectEnquirySpam, EXPIRED_FORM_MESSAGE, GUARD_FIELD_NAMES, hasPersonNameLetters, logBlockedSpam, verifyFormGuard } from '@/lib/spam-guard';

const keys = <T extends Record<string, string>>(o: T) => Object.keys(o) as [keyof T & string, ...(keyof T & string)[]];

const Schema = z.object({
  vehicle: z.enum(keys(VEHICLE_TYPES)).catch('car'),
  make: z.string().trim().min(2, 'Συμπληρώστε τη μάρκα').max(60),
  model: z.string().trim().min(1, 'Συμπληρώστε το μοντέλο').max(80),
  year: z.coerce.number({ error: 'Συμπληρώστε το έτος, π.χ. 2016' }).int('Συμπληρώστε το έτος, π.χ. 2016').min(1950, 'Συμπληρώστε το έτος, π.χ. 2016').max(new Date().getFullYear() + 1, 'Ελέγξτε το έτος'),
  fuel: z.enum(keys(FUELS)).catch('unsure'),
  cc: z.string().trim().max(20).regex(/\d/, 'Συμπληρώστε τα κυβικά, π.χ. 1364'),
  power: z.string().trim().max(20).regex(/\d/, 'Συμπληρώστε τους ίππους, π.χ. 90 PS ή 66 kW'),
  engine: z.string().trim().max(80).optional(),
  km: z.string().trim().max(20).optional(),
  need: z.enum(keys(NEEDS)).catch('engine-oil'),
  notes: z.string().trim().max(2000).optional(),
  name: z.string().trim().min(2, 'Συμπληρώστε το όνομά σας').max(120).refine(hasPersonNameLetters, 'Συμπληρώστε το όνομά σας με γράμματα'),
  phone: z.string().trim().max(30).refine(looksLikePhone, 'Συμπληρώστε ένα τηλέφωνο για να σας καλέσουμε'),
  email: z.union([z.literal(''), z.string().trim().toLowerCase().email('Μη έγκυρο e-mail').max(160)]).optional(),
  product: z.string().trim().max(120).optional(),
});

/** `values`: what was typed, sent back with the errors so the form can show it again (React resets a form after its action) */
export type OilFinderState = { ok: boolean; message: string; fieldErrors?: Record<string, string>; values?: Record<string, string>; challenge?: FormChallenge } | null;

export async function sendVehicleEnquiry(_prev: OilFinderState, formData: FormData): Promise<OilFinderState> {
  // A mistake is not a message: attempts get a loose budget here, and only a message that is about to be stored
  // counts against the strict one below — four typos used to lock a visitor out with nothing sent.
  const ip = ipKey(await clientIp());
  const tooMany = { ok: false, message: 'Λάβαμε ήδη αρκετά μηνύματα από εσάς. Δοκιμάστε ξανά αργότερα ή καλέστε μας.' };
  const thanks = 'Ευχαριστούμε! Θα σας καλέσουμε με το λιπαντικό που ζητά ο κατασκευαστής του οχήματός σας.';
  if (!(await rateLimit(`oil-finder-try:${ip}`, 20, 15 * 60 * 1000)).ok) return tooMany;
  if (formTooBig(formData)) return { ok: false, message: 'Η φόρμα είναι ασυνήθιστα μεγάλη.' };

  const guard = await verifyFormGuard('oil-finder', formData);
  if (guard.status === 'expired') return { ok: false, message: EXPIRED_FORM_MESSAGE, challenge: guard.freshChallenge };
  if (guard.status === 'spam') {
    logBlockedSpam('oil-finder', guard.reason);
    return { ok: true, message: thanks };
  }

  const parsed = Schema.safeParse(Object.fromEntries(formData));
  if (!parsed.success) {
    const fieldErrors: Record<string, string> = {};
    for (const issue of parsed.error.issues) fieldErrors[String(issue.path[0])] ??= issue.message;
    const values = Object.fromEntries([...formData].flatMap(([k, v]) => (typeof v === 'string' && !k.startsWith('$') && !GUARD_FIELD_NAMES.has(k) ? [[k, v.slice(0, 2000)]] : [])));
    return { ok: false, message: 'Ελέγξτε τα σημειωμένα πεδία.', fieldErrors, values };
  }

  const d = parsed.data;
  const spam = detectEnquirySpam({ subject: [d.make, d.model, d.engine].filter(Boolean).join(' '), message: d.notes });
  if (spam) {
    await consumeFormNonce(guard.nonce);
    logBlockedSpam('oil-finder', spam);
    return { ok: true, message: thanks };
  }

  // the product page passes its slug along: «ταιριάζει αυτό στο όχημά μου;»
  const product = d.product ? await getProductBySlug(d.product) : null;
  const productName = product ? [product.brand?.name, product.name].filter(Boolean).join(' ') : null;

  if (!(await rateLimit(`oil-finder:${ip}`, 4, 15 * 60 * 1000)).ok) return tooMany;
  if (d.email && !(await rateLimit(`oil-finder-email:${d.email}`, 4, 60 * 60 * 1000)).ok) return tooMany;
  if (!(await consumeFormNonce(guard.nonce))) {
    logBlockedSpam('oil-finder', 'replay');
    return { ok: true, message: thanks };
  }

  await saveEnquiry({
    kind: 'oil-finder',
    name: d.name,
    phone: d.phone,
    email: d.email,
    subject: `${d.make} ${d.model} ${d.year}`,
    message: d.notes,
    details: [
      ['Όχημα', VEHICLE_TYPES[d.vehicle as VehicleType]],
      ['Μάρκα', d.make],
      ['Μοντέλο', d.model],
      ['Έτος', String(d.year)],
      ['Καύσιμο', FUELS[d.fuel as Fuel]],
      ['Κυβικά', d.cc],
      ['Ίπποι', d.power],
      ['Κινητήρας', d.engine],
      ['Χιλιόμετρα', d.km],
      ['Χρειάζεται', NEEDS[d.need as Need]],
      ['Ρωτά για', productName],
    ],
  });
  return { ok: true, message: thanks };
}
