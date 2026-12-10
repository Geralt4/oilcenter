'use client';

import { useState, useTransition } from 'react';
import { CircleCheck, LoaderCircle, Undo2 } from 'lucide-react';
import { confirmWithdrawal, reviewWithdrawal, type WithdrawalFields } from '@/app/(store)/withdraw/actions';
import { buttonClass } from '@/components/ui/button';
import { telHref } from '@/lib/utils';
import { CONFIRM_BUTTON_LABEL, WITHDRAW_BUTTON_LABEL } from '@/lib/withdrawal-labels';

type Props = {
  source: 'order_page' | 'public_form';
  /** the order page's secret link, only when the page was opened with it */
  token?: string | null;
  initial?: Partial<WithdrawalFields>;
  /** order page: the order number is the page's own and is not typed */
  lockOrderNumber?: boolean;
  /** order page: start with only the withdraw button, the form opens on click */
  collapsed?: boolean;
  shopPhone: string;
  shopEmail: string;
};

const EMPTY: WithdrawalFields = { fullName: '', email: '', orderNumber: '', purchaseDescription: '', note: '' };

/**
 * The withdrawal function's two steps: the statement (only name, e-mail and which purchase are asked; nothing else is
 * required, no reason), then a read-only summary with ONE confirm button. What was typed is kept in state through every
 * error, limit or expired page, so nothing has to be typed twice.
 */
export function WithdrawalForm({ source, token = null, initial, lockOrderNumber = false, collapsed = false, shopPhone, shopEmail }: Props) {
  const [open, setOpen] = useState(!collapsed);
  const [values, setValues] = useState<WithdrawalFields>({ ...EMPTY, ...initial });
  const [step, setStep] = useState<'edit' | 'review' | 'done'>('edit');
  const [reviewToken, setReviewToken] = useState('');
  const [summary, setSummary] = useState<WithdrawalFields>(EMPTY);
  const [result, setResult] = useState<{ reference: string; submittedAt: string } | null>(null);
  const [message, setMessage] = useState<{ text: string; alternatives: boolean } | null>(null);
  const [errors, setErrors] = useState<Partial<Record<keyof WithdrawalFields, string>>>({});
  const [pending, startTransition] = useTransition();

  const set = (name: keyof WithdrawalFields) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => setValues((v) => ({ ...v, [name]: e.target.value }));
  const failure = (text: string) => setMessage({ text, alternatives: true });

  const review = (e: React.FormEvent) => {
    e.preventDefault();
    startTransition(async () => {
      setMessage(null);
      try {
        const r = await reviewWithdrawal({ fields: values, source, token });
        if (r.ok) {
          setErrors({});
          setReviewToken(r.token);
          setSummary(r.summary);
          setStep('review');
        } else {
          setErrors(r.fieldErrors ?? {});
          setMessage({ text: r.message, alternatives: Boolean(r.limited) });
        }
      } catch {
        failure('Κάτι πήγε στραβά και η δήλωση δεν στάλθηκε. Τα στοιχεία σας έμειναν συμπληρωμένα: δοκιμάστε ξανά ή στείλτε μας τη δήλωση με e-mail ή τηλεφωνικά.');
      }
    });
  };

  const confirm = () => {
    startTransition(async () => {
      setMessage(null);
      try {
        const r = await confirmWithdrawal(reviewToken);
        if (r.ok) {
          setResult({ reference: r.reference, submittedAt: r.submittedAt });
          setStep('done');
        } else {
          if (r.expired) setStep('edit');
          setMessage({ text: r.message, alternatives: Boolean(r.limited) });
        }
      } catch {
        failure('Δεν είμαστε βέβαιοι ότι η δήλωση καταχωρήθηκε. Πατήστε ξανά «' + CONFIRM_BUTTON_LABEL + '»: αν είχε ήδη καταχωρηθεί, θα δείτε τον ίδιο αριθμό δήλωσης.');
      }
    });
  };

  const alternatives = (
    <span className="mt-1 block">
      {shopEmail && <>E-mail: <a href={`mailto:${shopEmail}`} className="font-semibold underline">{shopEmail}</a> · </>}
      Τηλέφωνο: <a href={telHref(shopPhone)} className="tabular font-semibold underline">{shopPhone}</a>
    </span>
  );
  const notice = message && (
    <div role="alert" className="mb-4 rounded-2xl border border-red-200 bg-red-50 p-3 text-sm font-medium text-red-800">
      {message.text}
      {message.alternatives && alternatives}
    </div>
  );

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className={buttonClass({ variant: 'outline' })}>
        <Undo2 className="h-4 w-4" />
        {WITHDRAW_BUTTON_LABEL}
      </button>
    );
  }

  if (step === 'done' && result) {
    return (
      <div id="withdrawal-done" role="status" className="rounded-3xl bg-emerald-50 p-6 sm:p-8">
        <CircleCheck className="h-10 w-10 text-emerald-600" />
        <p className="mt-3 text-lg font-bold text-emerald-950">Λάβαμε τη δήλωση υπαναχώρησής σας</p>
        <p className="mt-2 text-emerald-900">
          Αριθμός δήλωσης <strong className="tabular">{result.reference}</strong>, υποβλήθηκε στις <strong className="tabular">{result.submittedAt}</strong>. Στείλαμε απόδειξη στο <strong>{summary.email}</strong>.
        </p>
        <p className="mt-2 text-sm text-emerald-900">Αν δεν τη λάβετε σε λίγα λεπτά, ελέγξτε τα ανεπιθύμητα ή επικοινωνήστε μαζί μας αναφέροντας τον αριθμό δήλωσης. {alternatives}</p>
      </div>
    );
  }

  if (step === 'review') {
    const row = (label: string, value: string) => (
      <div className="grid gap-1 py-2 sm:grid-cols-[12rem_1fr]">
        <dt className="text-sm text-ink-500">{label}</dt>
        <dd className="text-ink-950">{value || <span className="text-ink-400">—</span>}</dd>
      </div>
    );
    return (
      <div>
        {notice}
        <h2 className="text-xl font-bold text-ink-950">Ελέγξτε τη δήλωσή σας</h2>
        <p className="mt-1 text-ink-700">Δηλώνω ότι υπαναχωρώ από τη σύμβαση αγοράς που περιγράφεται παρακάτω.</p>
        <dl className="mt-4 divide-y divide-line rounded-2xl border border-line bg-white px-4">
          {row('Ονοματεπώνυμο', summary.fullName)}
          {row('E-mail για την απόδειξη', summary.email)}
          {row('Αριθμός παραγγελίας', summary.orderNumber)}
          {row('Περιγραφή αγοράς', summary.purchaseDescription)}
          {row('Σχόλιο', summary.note)}
        </dl>
        <div className="mt-5 flex flex-wrap items-center gap-4">
          <button type="button" onClick={confirm} disabled={pending} className={buttonClass({ size: 'lg' })}>
            {pending && <LoaderCircle className="h-5 w-5 animate-spin" />}
            {CONFIRM_BUTTON_LABEL}
          </button>
          <button type="button" onClick={() => setStep('edit')} disabled={pending} className="cursor-pointer text-sm font-semibold text-ink-600 underline hover:text-ink-900">
            Αλλαγή στοιχείων
          </button>
        </div>
      </div>
    );
  }

  const err = (name: keyof WithdrawalFields) => errors[name] && <p className="mt-1.5 text-sm font-medium text-red-600">{errors[name]}</p>;
  return (
    // method="post": should the page ever be used before its script loads, the name and e-mail must not end up in a URL
    <form onSubmit={review} method="post" noValidate className="grid gap-4 sm:grid-cols-2">
      {notice && <div className="sm:col-span-2">{notice}</div>}
      <div>
        <label htmlFor="w-name" className="label">Ονοματεπώνυμο</label>
        <input id="w-name" name="fullName" autoComplete="name" required value={values.fullName} onChange={set('fullName')} aria-invalid={Boolean(errors.fullName)} className="field" />
        {err('fullName')}
      </div>
      <div>
        <label htmlFor="w-email" className="label">E-mail για την απόδειξη</label>
        <input id="w-email" name="email" type="email" inputMode="email" autoComplete="email" required value={values.email} onChange={set('email')} aria-invalid={Boolean(errors.email)} className="field" />
        {err('email')}
      </div>
      <div>
        <label htmlFor="w-number" className="label">Αριθμός παραγγελίας {!lockOrderNumber && <span className="font-normal text-ink-500">(ή περιγραφή της αγοράς)</span>}</label>
        <input id="w-number" name="orderNumber" value={values.orderNumber} onChange={set('orderNumber')} readOnly={lockOrderNumber} placeholder="π.χ. OC-10002" aria-invalid={Boolean(errors.orderNumber)} className="field tabular read-only:bg-ink-50" />
        {err('orderNumber')}
        {!lockOrderNumber && <p className="mt-1.5 text-xs text-ink-500">Τον βρίσκετε στο e-mail επιβεβαίωσης της παραγγελίας.</p>}
      </div>
      {!lockOrderNumber && (
        <div>
          <label htmlFor="w-desc" className="label">Περιγραφή της αγοράς <span className="font-normal text-ink-500">(αν δεν έχετε τον αριθμό)</span></label>
          <input id="w-desc" name="purchaseDescription" value={values.purchaseDescription} onChange={set('purchaseDescription')} placeholder="π.χ. 2 × Motul 5W-30 5 L, 3 Δεκεμβρίου" aria-invalid={Boolean(errors.purchaseDescription)} className="field" />
          {err('purchaseDescription')}
        </div>
      )}
      <div className="sm:col-span-2">
        <label htmlFor="w-note" className="label">Σχόλιο <span className="font-normal text-ink-500">(προαιρετικό: π.χ. για ποια προϊόντα, αν όχι για όλα)</span></label>
        <textarea id="w-note" name="note" rows={3} value={values.note} onChange={set('note')} aria-invalid={Boolean(errors.note)} className="field resize-y" />
        {err('note')}
        <p className="mt-1.5 text-xs text-ink-500">Δεν χρειάζεται να αναφέρετε τον λόγο.</p>
      </div>
      <div className="sm:col-span-2">
        <button type="submit" disabled={pending} className={buttonClass({ variant: 'dark', size: 'lg' })}>
          {pending && <LoaderCircle className="h-5 w-5 animate-spin" />}
          Συνέχεια
        </button>
      </div>
    </form>
  );
}
