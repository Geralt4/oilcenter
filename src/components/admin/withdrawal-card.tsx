import Link from 'next/link';
import { attachWithdrawal, detachWithdrawal, resendWithdrawalMails, resolveWithdrawal } from '@/app/admin/actions';
import { AdminForm } from '@/components/admin/admin-form';
import { Check, Field } from '@/components/admin/ui';
import type { Order, Withdrawal, WithdrawalMail, WithdrawalOutcome } from '@/lib/db/schema';
import { cn, formatDateTime, formatDateTimeSeconds, formatPrice } from '@/lib/utils';
import { WITHDRAWAL_MAIL_LABELS } from '@/lib/withdrawal-mail';
import { OUTCOME_LABELS, VERIFICATION_LABELS, WINDOW_LABELS, windowStatus, withdrawalDeadline } from '@/lib/withdrawals';

type Props = {
  withdrawal: Withdrawal;
  order: Pick<Order, 'id' | 'number' | 'status' | 'receivedAt' | 'totalCents'> | null;
  mails: WithdrawalMail[];
  /** on the order's own page the order link is left out */
  showOrderLink?: boolean;
};

/** One withdrawal declaration as the owner sees it: the statement, the 14-day check, its mails and what to do. */
export function WithdrawalCard({ withdrawal: w, order, mails, showOrderLink = true }: Props) {
  const period = windowStatus(w.submittedAt, order);
  const deadline = order ? withdrawalDeadline(order.receivedAt) : null;
  const unsent = mails.filter((m) => !m.sentAt);
  const failing = unsent.filter((m) => m.attempts > 0 || m.givenUpAt);
  const row = (label: string, value: React.ReactNode) => (
    <div className="grid grid-cols-[9rem_1fr] gap-2 py-1">
      <dt className="text-ink-500">{label}</dt>
      <dd className="text-ink-900">{value ?? <span className="text-ink-400">—</span>}</dd>
    </div>
  );

  return (
    <article id={`w-${w.id}`} className={cn('rounded-2xl border p-4', w.resolvedAt ? 'border-line bg-white' : 'border-amber-300 bg-amber-50')}>
      <header className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="tabular font-bold text-ink-950">{w.reference}</h3>
        <span className={cn('rounded-full px-2.5 py-1 text-xs font-semibold', w.resolvedAt ? 'bg-emerald-100 text-emerald-800' : 'bg-amber-200 text-amber-950')}>
          {w.resolvedAt && w.outcome ? OUTCOME_LABELS[w.outcome] : 'Εκκρεμεί'}
        </span>
      </header>
      <dl className="mt-2 text-sm">
        {row('Υποβλήθηκε', <span className="tabular">{formatDateTimeSeconds(w.submittedAt)}</span>)}
        {row('Ονοματεπώνυμο', w.fullName)}
        {row('E-mail', <a href={`mailto:${w.email}`} className="text-petrol-500 hover:underline">{w.email}</a>)}
        {row('Παραγγελία', order ? (showOrderLink ? <Link href={`/admin/orders/${order.id}`} className="tabular font-semibold text-petrol-500 hover:underline">{order.number}</Link> : <span className="tabular">{order.number}</span>) : <span className="font-semibold text-amber-900">χωρίς αντιστοίχιση{w.orderNumberGiven ? ` (έγραψε «${w.orderNumberGiven}»)` : ''}</span>)}
        {row('Ταυτοποίηση', order && w.verification === 'none' ? 'αντιστοιχίστηκε από τη διαχείριση' : w.verification === 'number_email' ? `${VERIFICATION_LABELS.number_email} (δεν αποδεικνύει ότι τη δήλωσε ο ίδιος ο αγοραστής)` : VERIFICATION_LABELS[w.verification])}
        {w.purchaseDescription && row('Περιγραφή', w.purchaseDescription)}
        {w.note && row('Σχόλιο', <span className="whitespace-pre-line">{w.note}</span>)}
        {row('14 ημέρες', <>{WINDOW_LABELS[period]}{deadline ? <span className="text-ink-500"> · προθεσμία έως {formatDateTime(deadline)}</span> : null}</>)}
        {row('E-mail', (
          <ul>
            {mails.map((m) => (
              <li key={m.id} className={cn(!m.sentAt && (m.attempts > 0 || m.givenUpAt) && 'font-semibold text-red-700')}>
                {WITHDRAWAL_MAIL_LABELS[m.kind]}: {m.sentAt ? `στάλθηκε ${formatDateTime(m.sentAt)}` : m.givenUpAt ? 'ΔΕΝ στάλθηκε (σταμάτησαν οι προσπάθειες)' : m.attempts > 0 ? `ΔΕΝ στάλθηκε ακόμη (${m.attempts} προσπάθειες)` : 'σε αναμονή'}
                {!m.sentAt && m.lastError && <span className="block text-xs font-normal text-red-700">{m.lastError}</span>}
              </li>
            ))}
          </ul>
        ))}
        {w.resolvedAt && row('Διεκπεραίωση', <>{formatDateTime(w.resolvedAt)} · {w.resolvedBy}{w.refundCents !== null ? <span className="block tabular text-ink-900">Επιστροφή {formatPrice(w.refundCents)}</span> : null}{w.resolutionNote ? <span className="block text-ink-700">{w.resolutionNote}</span> : null}</>)}
      </dl>

      {failing.length > 0 && (
        <AdminForm action={resendWithdrawalMails} submitLabel="Αποστολή ξανά" variant="dark" size="sm" className="mt-3">
          <input type="hidden" name="id" value={w.id} />
          <input type="hidden" name="orderId" value={order?.id ?? ''} />
        </AdminForm>
      )}

      {order && (w.verification === 'none' || w.verification === 'number_email') && (
        <AdminForm action={detachWithdrawal} submitLabel="Αποσύνδεση από την παραγγελία" variant="outline" size="sm" className="mt-3">
          <input type="hidden" name="id" value={w.id} />
          <input type="hidden" name="orderId" value={order.id} />
          <p className="text-xs text-ink-600">Αν η δήλωση αντιστοιχίστηκε σε λάθος παραγγελία. Η αναμονή της παραγγελίας λήγει αν δεν υπάρχει άλλη δήλωση.</p>
        </AdminForm>
      )}

      {!order && (
        <AdminForm action={attachWithdrawal} submitLabel="Αντιστοίχιση" variant="outline" size="sm" className="mt-4 border-t border-amber-200 pt-3">
          <input type="hidden" name="id" value={w.id} />
          <Field label="Αντιστοίχιση σε παραγγελία" hint="Αν βρήκατε την παραγγελία (π.χ. από το όνομα ή το e-mail). Αν δεν έχει παραδοθεί, μπαίνει σε αναμονή.">
            <input name="orderNumber" defaultValue={w.orderNumberGiven ?? ''} placeholder="OC-10002" className="field tabular" />
          </Field>
        </AdminForm>
      )}

      {!w.resolvedAt && (
        <AdminForm action={resolveWithdrawal} submitLabel="Σημείωση ως διεκπεραιωμένη" variant="dark" size="sm" className="mt-4 border-t border-amber-200 pt-3">
          <input type="hidden" name="id" value={w.id} />
          <input type="hidden" name="orderId" value={order?.id ?? ''} />
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Τι έγινε">
              <select name="outcome" defaultValue="" className="field cursor-pointer">
                <option value="" disabled>Επιλέξτε…</option>
                {(Object.keys(OUTCOME_LABELS) as WithdrawalOutcome[]).map((o) => <option key={o} value={o}>{OUTCOME_LABELS[o]}</option>)}
              </select>
            </Field>
            <Field label="Ποσό επιστροφής (€)" hint={`Υποχρεωτικό για «μέρος των χρημάτων».${order ? ` Για «όλα τα χρήματα», αν το αφήσετε κενό, μπαίνει όσο μένει από τα ${formatPrice(order.totalCents)} της παραγγελίας.` : ''}`}>
              <input name="refundAmount" inputMode="decimal" autoComplete="off" className="field tabular" placeholder="π.χ. 12,90" />
            </Field>
            <Field label="Σημείωση" hint="Υποχρεωτική για «μέρος των χρημάτων» και «δεν ισχύει». Δεν τη βλέπει ο πελάτης.">
              <input name="resolutionNote" maxLength={1000} className="field" placeholder="π.χ. επιστροφή στην κάρτα 12/12, αναφορά Viva …" />
            </Field>
          </div>
          <div className="mt-3">
            <Check name="notifyRefund" label="Ενημέρωση του πελάτη με e-mail για την επιστροφή" hint="Μόνο για «όλα» ή «μέρος των χρημάτων». Αν ο πελάτης ενημερώθηκε ήδη για ολόκληρη την επιστροφή από τη σελίδα της παραγγελίας, δεν στέλνεται δεύτερο." defaultChecked />
          </div>
          <p className="mt-2 text-xs text-ink-600">Πρώτα επιστρέψτε τα χρήματα (στον πάροχο πληρωμών ή με μεταφορά). Για ολόκληρο το ποσό σημειώστε και «Επιστροφή χρημάτων» στην πληρωμή της παραγγελίας: ο πελάτης παίρνει ένα μόνο e-mail. Η δήλωση εδώ κρατά το αρχείο.</p>
        </AdminForm>
      )}
    </article>
  );
}
