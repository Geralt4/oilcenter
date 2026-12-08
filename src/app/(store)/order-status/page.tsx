import type { Metadata } from 'next';
import { Mail } from 'lucide-react';
import { Breadcrumbs } from '@/components/store/product-listing';
import { buttonClass } from '@/components/ui/button';
import { getSettings } from '@/lib/settings.server';
import { requireOrderingOrHistory } from '@/lib/catalogue-mode';
import { lookupOrder } from './actions';

export const metadata: Metadata = { title: 'Η παραγγελία μου', robots: { index: false, follow: true } };

/** What the buyer is told when the card payment sends them back here (see api/payments/viva/return/route.ts). */
function paymentNotice(state: string | undefined, phone: string): { title: string; text: string; tone: 'amber' | 'red' } | null {
  const call = phone ? ` Αν δεν έχετε τον αριθμό της παραγγελίας ή χρειάζεστε βοήθεια, καλέστε μας στο ${phone}.` : '';
  if (state === 'failed') {
    return { title: 'Η πληρωμή δεν ολοκληρώθηκε', text: `Η παραγγελία σας δεν έχει εξοφληθεί. Για να δοκιμάσετε ξανά με κάρτα, συμπληρώστε παρακάτω τον αριθμό της παραγγελίας και το e-mail σας: θα λάβετε e-mail με τον σύνδεσμο της παραγγελίας, όπου θα βρείτε το κουμπί «Πληρωμή με κάρτα».${call}`, tone: 'red' };
  }
  if (state === 'pending') {
    return { title: 'Η πληρωμή σας βρίσκεται σε επεξεργασία', text: `Μην πληρώσετε ξανά: η παραγγελία θα ενημερωθεί μόλις ολοκληρωθεί η πληρωμή (για παράδειγμα, μέσω IRIS μπορεί να χρειαστούν λίγα λεπτά). Παρακάτω μπορείτε να ζητήσετε να σας σταλεί ξανά ο σύνδεσμός της με e-mail.${call}`, tone: 'amber' };
  }
  if (state === 'review') {
    return { title: 'Λάβαμε την πληρωμή σας', text: `Η παραγγελία σας χρειάζεται έλεγχο από εμάς. Μην πληρώσετε ξανά: θα επικοινωνήσουμε μαζί σας το συντομότερο.${call}`, tone: 'amber' };
  }
  return null;
}

export default async function OrderStatusPage({ searchParams }: { searchParams: Promise<{ error?: string; payment?: string; sent?: string }> }) {
  await requireOrderingOrHistory();
  const { error, payment, sent } = await searchParams;
  const notice = paymentNotice(payment, (await getSettings()).shop.phone);
  return (
    <div className="container-page max-w-xl py-6 sm:py-8">
      <Breadcrumbs items={[{ name: 'Η παραγγελία μου', href: '/order-status' }]} />
      <h1 className="display mt-5 text-4xl sm:text-5xl">Η παραγγελία μου</h1>
      {notice && (
        <div role="status" className={notice.tone === 'red' ? 'mt-5 rounded-2xl border border-red-200 bg-red-50 p-4 text-red-900' : 'mt-5 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-amber-900'}>
          <p className="font-bold">{notice.title}</p>
          <p className="mt-1 text-sm">{notice.text}</p>
        </div>
      )}
      <p className="mt-3 text-ink-600">Συμπληρώστε τον αριθμό της παραγγελίας (τον βρίσκετε στο e-mail επιβεβαίωσης ή στη σελίδα της παραγγελίας) και το e-mail με το οποίο την κάνατε, και θα σας στείλουμε e-mail με τον σύνδεσμό της.</p>

      <form action={lookupOrder} className="mt-7 space-y-4 rounded-3xl border border-line bg-white p-6 shadow-tile">
        {sent === '1' && (
          <p role="status" className="rounded-2xl border border-emerald-200 bg-emerald-50 p-3 text-sm font-medium text-emerald-800">
            Αν υπάρχει παραγγελία με αυτά τα στοιχεία, θα λάβετε σε λίγα λεπτά e-mail με τον σύνδεσμό της.
          </p>
        )}
        {error === 'rate' && (
          <p role="alert" className="rounded-2xl border border-red-200 bg-red-50 p-3 text-sm font-medium text-red-800">
            Πολλές προσπάθειες. Δοκιμάστε ξανά σε λίγα λεπτά.
          </p>
        )}
        <div>
          <label htmlFor="number" className="label">Αριθμός παραγγελίας</label>
          <input id="number" name="number" required placeholder="OC-10001" autoCapitalize="characters" className="field tabular uppercase placeholder:normal-case" />
        </div>
        <div>
          <label htmlFor="email" className="label">E-mail</label>
          <input id="email" name="email" type="email" inputMode="email" autoComplete="email" required className="field" />
        </div>
        <button type="submit" className={buttonClass({ variant: 'dark', size: 'lg', full: true })}><Mail className="h-4 w-4" />Αποστολή συνδέσμου</button>
      </form>
    </div>
  );
}
